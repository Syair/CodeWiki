-- COD-79: project-scoped private viewers with explicit invitation acceptance
-- and immediate revocation. Workspace membership alone never grants access to
-- every project in that workspace.

alter table public.workspace_members
  drop constraint workspace_members_role_check;
alter table public.workspace_members
  add constraint workspace_members_role_check
  check (role in ('owner', 'administrator', 'editor', 'viewer'));

create table public.cloud_project_members (
  cloud_project_id uuid not null references public.cloud_projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'administrator', 'editor', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (cloud_project_id, user_id)
);

create table public.cloud_project_invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  cloud_project_id uuid not null references public.cloud_projects(id) on delete cascade,
  email text not null check (email = lower(btrim(email)) and char_length(email) between 3 and 320),
  role text not null default 'viewer' check (role in ('administrator', 'editor', 'viewer')),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'revoked')),
  invited_by uuid not null references auth.users(id) on delete restrict,
  accepted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  revoked_at timestamptz,
  unique (cloud_project_id, email)
);

create index cloud_project_members_user_idx
  on public.cloud_project_members(user_id, cloud_project_id);
create index cloud_project_invitations_email_idx
  on public.cloud_project_invitations(email, status);

alter table public.cloud_project_members enable row level security;
alter table public.cloud_project_invitations enable row level security;
revoke all on public.cloud_project_members from anon, authenticated;
revoke all on public.cloud_project_invitations from anon, authenticated;

create function public.can_read_cloud_project(target_project_id uuid)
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
      and (
        public.is_workspace_owner(project.workspace_id)
        or exists (
          select 1
          from public.cloud_project_members member
          where member.cloud_project_id = project.id
            and member.user_id = auth.uid()
        )
      )
  );
$$;

revoke all on function public.can_read_cloud_project(uuid) from public;
grant execute on function public.can_read_cloud_project(uuid) to authenticated;

-- Existing owners become explicit project owners. Future personal projects are
-- seeded by the replacement create function below.
insert into public.cloud_project_members(cloud_project_id, user_id, role)
select project.id, member.user_id, 'owner'
from public.cloud_projects project
join public.workspace_members member on member.workspace_id = project.workspace_id
where member.role = 'owner'
on conflict (cloud_project_id, user_id) do nothing;

drop policy cloud_projects_owner_read on public.cloud_projects;
create policy cloud_projects_member_read on public.cloud_projects
  for select to authenticated
  using (public.can_read_cloud_project(id));

drop policy snapshots_owner_read on public.snapshots;
create policy snapshots_member_read on public.snapshots
  for select to authenticated
  using (public.can_read_cloud_project(cloud_project_id));

drop policy snapshot_pages_owner_read on public.snapshot_pages;
create policy snapshot_pages_member_read on public.snapshot_pages
  for select to authenticated
  using (
    exists (
      select 1
      from public.snapshots snapshot
      where snapshot.id = snapshot_pages.snapshot_id
        and public.can_read_cloud_project(snapshot.cloud_project_id)
    )
  );

drop policy snapshot_assets_owner_read on public.snapshot_assets;
create policy snapshot_assets_member_read on public.snapshot_assets
  for select to authenticated
  using (
    exists (
      select 1
      from public.snapshots snapshot
      where snapshot.id = snapshot_assets.snapshot_id
        and public.can_read_cloud_project(snapshot.cloud_project_id)
    )
  );

create policy cloud_project_members_self_or_owner_read on public.cloud_project_members
  for select to authenticated
  using (
    user_id = auth.uid()
    or public.is_cloud_project_owner(cloud_project_id)
  );

create policy cloud_project_invitations_owner_read on public.cloud_project_invitations
  for select to authenticated
  using (public.is_cloud_project_owner(cloud_project_id));

create or replace function public.create_personal_cloud_project(p_project_name text)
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

  insert into public.cloud_project_members(cloud_project_id, user_id, role)
  values (project_id, caller_id, 'owner');

  return project_id;
end;
$$;

create function public.invite_cloud_project_viewer(
  p_target_project_id uuid,
  p_email text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_email text := lower(btrim(p_email));
  target_workspace_id uuid;
  invitation_id uuid;
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;
  if normalized_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    or char_length(normalized_email) > 320 then
    raise exception 'a valid invitation email is required' using errcode = '22023';
  end if;

  select project.workspace_id into strict target_workspace_id
  from public.cloud_projects project
  where project.id = p_target_project_id;

  if exists (
    select 1
    from public.cloud_project_members member
    join auth.users account on account.id = member.user_id
    where member.cloud_project_id = p_target_project_id
      and lower(account.email) = normalized_email
  ) then
    raise exception 'account is already a project member' using errcode = '23505';
  end if;

  insert into public.cloud_project_invitations(
    workspace_id, cloud_project_id, email, role, status, invited_by
  ) values (
    target_workspace_id, p_target_project_id, normalized_email, 'viewer', 'pending', auth.uid()
  )
  on conflict (cloud_project_id, email) do update
  set status = 'pending',
      role = 'viewer',
      invited_by = auth.uid(),
      accepted_by = null,
      accepted_at = null,
      revoked_at = null,
      created_at = now()
  returning id into invitation_id;

  return invitation_id;
end;
$$;

create function public.list_cloud_project_members(p_target_project_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare result jsonb;
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(entry order by entry->>'email'), '[]'::jsonb)
  into result
  from (
    select jsonb_build_object(
      'invitationId', invitation.id,
      'userId', member.user_id,
      'email', lower(account.email),
      'role', member.role,
      'status', 'accepted'
    ) as entry
    from public.cloud_project_members member
    join auth.users account on account.id = member.user_id
    left join public.cloud_project_invitations invitation
      on invitation.cloud_project_id = member.cloud_project_id
      and invitation.accepted_by = member.user_id
      and invitation.status = 'accepted'
    where member.cloud_project_id = p_target_project_id

    union all

    select jsonb_build_object(
      'invitationId', invitation.id,
      'userId', null,
      'email', invitation.email,
      'role', invitation.role,
      'status', invitation.status
    ) as entry
    from public.cloud_project_invitations invitation
    where invitation.cloud_project_id = p_target_project_id
      and invitation.status = 'pending'
  ) rows;

  return result;
end;
$$;

create function public.list_my_cloud_project_invitations()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_email text := lower(auth.jwt()->>'email');
  result jsonb;
begin
  if auth.uid() is null or caller_email is null then
    raise exception 'authenticated email required' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', invitation.id,
    'cloudProjectId', invitation.cloud_project_id,
    'projectName', project.name,
    'role', invitation.role,
    'status', invitation.status
  ) order by invitation.created_at), '[]'::jsonb)
  into result
  from public.cloud_project_invitations invitation
  join public.cloud_projects project on project.id = invitation.cloud_project_id
  where invitation.email = caller_email
    and invitation.status = 'pending';

  return result;
end;
$$;

create function public.accept_cloud_project_invitation(p_invitation_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  caller_email text := lower(auth.jwt()->>'email');
  invitation public.cloud_project_invitations%rowtype;
begin
  if caller_id is null or caller_email is null then
    raise exception 'authenticated email required' using errcode = '42501';
  end if;

  select candidate.* into invitation
  from public.cloud_project_invitations candidate
  where candidate.id = p_invitation_id
  for update;

  if not found or invitation.status <> 'pending' or invitation.email <> caller_email then
    raise exception 'pending invitation for this account not found' using errcode = '42501';
  end if;

  insert into public.workspace_members(workspace_id, user_id, role)
  values (invitation.workspace_id, caller_id, 'viewer')
  on conflict (workspace_id, user_id) do nothing;

  insert into public.cloud_project_members(cloud_project_id, user_id, role)
  values (invitation.cloud_project_id, caller_id, invitation.role)
  on conflict (cloud_project_id, user_id) do update
  set role = case
    when public.cloud_project_members.role in ('owner', 'administrator', 'editor')
      then public.cloud_project_members.role
    else excluded.role
  end;

  update public.cloud_project_invitations
  set status = 'accepted', accepted_by = caller_id, accepted_at = now(), revoked_at = null
  where id = invitation.id;

  return invitation.cloud_project_id;
end;
$$;

create function public.revoke_cloud_project_member(
  p_target_project_id uuid,
  p_target_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare target_workspace_id uuid;
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;
  if p_target_user_id = auth.uid() or exists (
    select 1 from public.cloud_project_members member
    where member.cloud_project_id = p_target_project_id
      and member.user_id = p_target_user_id
      and member.role = 'owner'
  ) then
    raise exception 'project owner cannot be revoked' using errcode = '42501';
  end if;

  select project.workspace_id into strict target_workspace_id
  from public.cloud_projects project where project.id = p_target_project_id;

  delete from public.cloud_project_members member
  where member.cloud_project_id = p_target_project_id
    and member.user_id = p_target_user_id;

  update public.cloud_project_invitations invitation
  set status = 'revoked', revoked_at = now()
  where invitation.cloud_project_id = p_target_project_id
    and invitation.accepted_by = p_target_user_id
    and invitation.status = 'accepted';

  if not exists (
    select 1
    from public.cloud_project_members member
    join public.cloud_projects project on project.id = member.cloud_project_id
    where project.workspace_id = target_workspace_id
      and member.user_id = p_target_user_id
  ) then
    delete from public.workspace_members member
    where member.workspace_id = target_workspace_id
      and member.user_id = p_target_user_id
      and member.role <> 'owner';
  end if;
end;
$$;

revoke all on function public.invite_cloud_project_viewer(uuid, text) from public;
revoke all on function public.list_cloud_project_members(uuid) from public;
revoke all on function public.list_my_cloud_project_invitations() from public;
revoke all on function public.accept_cloud_project_invitation(uuid) from public;
revoke all on function public.revoke_cloud_project_member(uuid, uuid) from public;
grant execute on function public.invite_cloud_project_viewer(uuid, text) to authenticated;
grant execute on function public.list_cloud_project_members(uuid) to authenticated;
grant execute on function public.list_my_cloud_project_invitations() to authenticated;
grant execute on function public.accept_cloud_project_invitation(uuid) to authenticated;
grant execute on function public.revoke_cloud_project_member(uuid, uuid) to authenticated;

create or replace function public.get_current_page(
  p_target_project_id uuid,
  p_target_slug text
)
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
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;

  return query
  select
    snapshot.id,
    page.page_id,
    page.slug,
    page.title,
    coalesce(page.mdx, blob.text_content),
    snapshot.source_repository,
    snapshot.source_ref,
    snapshot.source_commit_sha,
    snapshot.wiki_revision
  from public.cloud_projects project
  join public.snapshots snapshot on snapshot.id = project.current_snapshot_id
  join public.snapshot_pages page on page.snapshot_id = snapshot.id
  join public.content_blobs blob on blob.sha256 = page.content_sha256
  where project.id = p_target_project_id and page.slug = p_target_slug;
end;
$$;

create or replace function public.get_hosted_wiki(
  p_target_project_id uuid,
  p_page_key text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_snapshot public.snapshots%rowtype;
  selected_page public.snapshot_pages%rowtype;
  selected_mdx text;
  routing_map jsonb;
  page_id_from_key text;
  page_summaries jsonb;
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;

  select snapshot.* into current_snapshot
  from public.cloud_projects project
  join public.snapshots snapshot on snapshot.id = project.current_snapshot_id
  where project.id = p_target_project_id;
  if not found then return null; end if;

  page_id_from_key := substring(p_page_key from '.*--(.+)$');
  select page.* into selected_page
  from public.snapshot_pages page
  where page.snapshot_id = current_snapshot.id
    and (
      page.page_id = p_page_key
      or page.page_id = page_id_from_key
      or page.slug = p_page_key
    )
  order by
    case when page.page_id = page_id_from_key then 0
         when page.page_id = p_page_key then 1
         else 2 end
  limit 1;
  if not found then return null; end if;

  select coalesce(selected_page.mdx, blob.text_content) into selected_mdx
  from public.content_blobs blob
  where blob.sha256 = selected_page.content_sha256;

  select blob.text_content::jsonb into routing_map
  from public.content_blobs blob
  where blob.sha256 = current_snapshot.routing_map_sha256;

  if routing_map is null then
    select jsonb_build_object(
      'version', 4,
      'pages', jsonb_agg(jsonb_build_object(
        'id', page.page_id,
        'slug', page.slug,
        'path', page.slug || '.mdx',
        'url', '/wiki/' || page.slug || '--' || page.page_id,
        'title', page.title,
        'type', 'flow',
        'parent', null,
        'provenance', null,
        'references', '[]'::jsonb,
        'symbols', '[]'::jsonb,
        'files', '[]'::jsonb,
        'lines', '[]'::jsonb,
        'capabilities', '[]'::jsonb
      ) order by page.title, page.page_id),
      'byFile', '{}'::jsonb,
      'bySymbol', '{}'::jsonb
    ) into routing_map
    from public.snapshot_pages page
    where page.snapshot_id = current_snapshot.id;
  end if;

  select jsonb_agg(
    jsonb_build_object(
      'id', page.page_id,
      'slug', page.slug,
      'title', page.title,
      'parent', map_page->>'parent'
    ) order by page.title, page.page_id
  ) into page_summaries
  from public.snapshot_pages page
  left join lateral (
    select entry as map_page
    from jsonb_array_elements(coalesce(routing_map->'pages', '[]'::jsonb)) entry
    where entry->>'id' = page.page_id
    limit 1
  ) mapped on true
  where page.snapshot_id = current_snapshot.id;

  return jsonb_build_object(
    'snapshotId', current_snapshot.id,
    'sourceRevision', jsonb_build_object(
      'repository', current_snapshot.source_repository,
      'ref', current_snapshot.source_ref,
      'commitSha', current_snapshot.source_commit_sha
    ),
    'wikiRevision', current_snapshot.wiki_revision,
    'page', jsonb_build_object(
      'id', selected_page.page_id,
      'slug', selected_page.slug,
      'title', selected_page.title,
      'mdx', selected_mdx,
      'contentSha256', selected_page.content_sha256
    ),
    'pages', coalesce(page_summaries, '[]'::jsonb),
    'routingMap', coalesce(routing_map, '{}'::jsonb)
  );
end;
$$;
