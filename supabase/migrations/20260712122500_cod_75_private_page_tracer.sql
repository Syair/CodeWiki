-- COD-75: the smallest real private publish/read tracer.
-- All exposed tables are deny-by-default; authenticated users reach writes
-- through narrowly-scoped RPCs that re-check ownership with auth.uid().

create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  created_at timestamptz not null default now()
);

create table public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table public.cloud_projects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 160),
  current_snapshot_id uuid,
  created_at timestamptz not null default now()
);

create table public.snapshots (
  id uuid primary key default gen_random_uuid(),
  cloud_project_id uuid not null references public.cloud_projects(id) on delete cascade,
  source_repository text not null default '',
  source_ref text not null check (char_length(source_ref) between 1 and 512),
  source_commit_sha text not null check (source_commit_sha ~ '^[0-9a-f]{7,64}$'),
  wiki_revision text not null check (wiki_revision ~ '^[0-9a-f]{64}$'),
  schema_version integer not null check (schema_version > 0),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  unique (cloud_project_id, source_repository, source_ref, source_commit_sha, wiki_revision)
);

alter table public.cloud_projects
  add constraint cloud_projects_current_snapshot_fk
  foreign key (current_snapshot_id) references public.snapshots(id) on delete set null;

create table public.snapshot_pages (
  snapshot_id uuid not null references public.snapshots(id) on delete cascade,
  page_id text not null check (char_length(page_id) between 1 and 160),
  slug text not null check (slug ~ '^[A-Za-z0-9][A-Za-z0-9-]*$'),
  title text not null check (char_length(title) between 1 and 300),
  mdx text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  primary key (snapshot_id, page_id),
  unique (snapshot_id, slug)
);

create index cloud_projects_workspace_idx on public.cloud_projects(workspace_id);
create index snapshots_project_created_idx
  on public.snapshots(cloud_project_id, created_at desc);

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.cloud_projects enable row level security;
alter table public.snapshots enable row level security;
alter table public.snapshot_pages enable row level security;

create function public.is_workspace_owner(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.workspace_members member
    where member.workspace_id = target_workspace_id
      and member.user_id = auth.uid()
      and member.role = 'owner'
  );
$$;

create function public.is_cloud_project_owner(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.cloud_projects project
    where project.id = target_project_id
      and public.is_workspace_owner(project.workspace_id)
  );
$$;

revoke all on function public.is_workspace_owner(uuid) from public;
revoke all on function public.is_cloud_project_owner(uuid) from public;
grant execute on function public.is_workspace_owner(uuid) to authenticated;
grant execute on function public.is_cloud_project_owner(uuid) to authenticated;

create policy workspaces_owner_read on public.workspaces
  for select to authenticated
  using (public.is_workspace_owner(id));

create policy workspace_members_owner_read on public.workspace_members
  for select to authenticated
  using (user_id = auth.uid() or public.is_workspace_owner(workspace_id));

create policy cloud_projects_owner_read on public.cloud_projects
  for select to authenticated
  using (public.is_workspace_owner(workspace_id));

create policy snapshots_owner_read on public.snapshots
  for select to authenticated
  using (public.is_cloud_project_owner(cloud_project_id));

create policy snapshot_pages_owner_read on public.snapshot_pages
  for select to authenticated
  using (
    exists (
      select 1
      from public.snapshots snapshot
      where snapshot.id = snapshot_pages.snapshot_id
        and public.is_cloud_project_owner(snapshot.cloud_project_id)
    )
  );

revoke all on public.workspaces from anon, authenticated;
revoke all on public.workspace_members from anon, authenticated;
revoke all on public.cloud_projects from anon, authenticated;
revoke all on public.snapshots from anon, authenticated;
revoke all on public.snapshot_pages from anon, authenticated;
grant select on public.workspaces to authenticated;
grant select on public.workspace_members to authenticated;
grant select on public.cloud_projects to authenticated;
grant select on public.snapshots to authenticated;
grant select on public.snapshot_pages to authenticated;

create function public.create_personal_cloud_project(p_project_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  workspace_id uuid;
  project_id uuid;
  normalized_name text := btrim(p_project_name);
begin
  if caller_id is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if char_length(normalized_name) < 1 or char_length(normalized_name) > 120 then
    raise exception 'project name must contain 1 to 120 characters' using errcode = '22023';
  end if;

  insert into public.workspaces(name)
  values (normalized_name)
  returning id into workspace_id;

  insert into public.workspace_members(workspace_id, user_id, role)
  values (workspace_id, caller_id, 'owner');

  insert into public.cloud_projects(workspace_id, name)
  values (workspace_id, normalized_name)
  returning id into project_id;

  return project_id;
end;
$$;

revoke all on function public.create_personal_cloud_project(text) from public;
grant execute on function public.create_personal_cloud_project(text) to authenticated;

create function public.publish_one_page(
  p_target_project_id uuid,
  p_source_repository text,
  p_source_ref text,
  p_source_commit_sha text,
  p_wiki_revision text,
  p_schema_version integer,
  p_page_id text,
  p_page_slug text,
  p_page_title text,
  p_page_mdx text,
  p_page_content_sha256 text
)
returns table(snapshot_id uuid, created boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  found_snapshot_id uuid;
  was_created boolean := false;
  existing_page public.snapshot_pages%rowtype;
begin
  if caller_id is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;
  if p_source_commit_sha !~ '^[0-9a-f]{7,64}$'
    or p_wiki_revision !~ '^[0-9a-f]{64}$'
    or p_page_content_sha256 !~ '^[0-9a-f]{64}$'
    or p_schema_version < 1 then
    raise exception 'invalid publication metadata' using errcode = '22023';
  end if;

  insert into public.snapshots(
    cloud_project_id,
    source_repository,
    source_ref,
    source_commit_sha,
    wiki_revision,
    schema_version,
    created_by
  ) values (
    p_target_project_id,
    coalesce(p_source_repository, ''),
    p_source_ref,
    p_source_commit_sha,
    p_wiki_revision,
    p_schema_version,
    caller_id
  )
  on conflict (cloud_project_id, source_repository, source_ref, source_commit_sha, wiki_revision)
  do nothing
  returning id into found_snapshot_id;

  if found_snapshot_id is not null then
    was_created := true;
  else
    select snapshot.id into found_snapshot_id
    from public.snapshots snapshot
    where snapshot.cloud_project_id = p_target_project_id
      and snapshot.source_repository = coalesce(p_source_repository, '')
      and snapshot.source_ref = p_source_ref
      and snapshot.source_commit_sha = p_source_commit_sha
      and snapshot.wiki_revision = p_wiki_revision;
  end if;

  insert into public.snapshot_pages(
    snapshot_id, page_id, slug, title, mdx, content_sha256
  ) values (
    found_snapshot_id, p_page_id, p_page_slug, p_page_title, p_page_mdx, p_page_content_sha256
  )
  on conflict on constraint snapshot_pages_pkey do nothing;

  select page.* into existing_page
  from public.snapshot_pages page
  where page.snapshot_id = found_snapshot_id and page.page_id = p_page_id;

  if existing_page.slug <> p_page_slug
    or existing_page.title <> p_page_title
    or existing_page.mdx <> p_page_mdx
    or existing_page.content_sha256 <> p_page_content_sha256 then
    raise exception 'wiki revision conflicts with existing immutable content'
      using errcode = '23505';
  end if;

  update public.cloud_projects project
  set current_snapshot_id = found_snapshot_id
  where project.id = p_target_project_id;

  return query select found_snapshot_id, was_created;
end;
$$;

revoke all on function public.publish_one_page(
  uuid, text, text, text, text, integer, text, text, text, text, text
) from public;
grant execute on function public.publish_one_page(
  uuid, text, text, text, text, integer, text, text, text, text, text
) to authenticated;

create function public.get_current_page(p_target_project_id uuid, p_target_slug text)
returns table(
  snapshot_id uuid,
  page_id text,
  slug text,
  title text,
  mdx text,
  source_repository text,
  source_ref text,
  source_commit_sha text,
  wiki_revision text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;

  return query
  select
    snapshot.id,
    page.page_id,
    page.slug,
    page.title,
    page.mdx,
    snapshot.source_repository,
    snapshot.source_ref,
    snapshot.source_commit_sha,
    snapshot.wiki_revision
  from public.cloud_projects project
  join public.snapshots snapshot on snapshot.id = project.current_snapshot_id
  join public.snapshot_pages page on page.snapshot_id = snapshot.id
  where project.id = p_target_project_id and page.slug = p_target_slug;
end;
$$;

revoke all on function public.get_current_page(uuid, text) from public;
grant execute on function public.get_current_page(uuid, text) to authenticated;
