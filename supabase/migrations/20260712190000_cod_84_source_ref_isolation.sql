-- COD-84: normalized source refs with independent current snapshot pointers.

create function public.normalize_source_ref(value text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare normalized text := btrim(value);
begin
  normalized := regexp_replace(normalized, '^refs/heads/', '');
  normalized := regexp_replace(normalized, '/+', '/', 'g');
  if char_length(normalized) < 1 or char_length(normalized) > 512
    or normalized like '/%' or normalized like '%/'
    or normalized like '%..%' or normalized ~ '[[:space:]~^:?*\[\\]'
  then raise exception 'invalid source ref' using errcode = '22023'; end if;
  return normalized;
end;
$$;

revoke all on function public.normalize_source_ref(text) from public;

alter table public.snapshots add column source_ref_key text;
update public.snapshots set source_ref_key = public.normalize_source_ref(source_ref);
update public.snapshots set source_ref = source_ref_key;
alter table public.snapshots alter column source_ref_key set not null;
create unique index snapshots_normalized_revision_unique
  on public.snapshots(cloud_project_id, source_repository, source_ref_key, source_commit_sha, wiki_revision);

create function public.set_snapshot_source_ref_key()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.source_ref_key := public.normalize_source_ref(new.source_ref);
  new.source_ref := new.source_ref_key;
  return new;
end;
$$;
create trigger snapshots_normalize_source_ref
before insert or update of source_ref on public.snapshots
for each row execute function public.set_snapshot_source_ref_key();
revoke all on function public.set_snapshot_source_ref_key() from public;

create table public.cloud_project_refs (
  cloud_project_id uuid not null references public.cloud_projects(id) on delete cascade,
  source_ref text not null,
  is_default boolean not null default false,
  current_snapshot_id uuid references public.snapshots(id) on delete set null,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (cloud_project_id, source_ref)
);
create unique index cloud_project_one_default_ref
  on public.cloud_project_refs(cloud_project_id) where is_default;
alter table public.cloud_project_refs enable row level security;
revoke all on public.cloud_project_refs from anon, authenticated;

insert into public.cloud_project_refs(cloud_project_id, source_ref, is_default, current_snapshot_id)
select project.id, snapshot.source_ref_key, true, snapshot.id
from public.cloud_projects project
join public.snapshots snapshot on snapshot.id = project.current_snapshot_id;

create function public.route_snapshot_current_pointer()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  published_ref text;
  default_ref text;
begin
  if new.current_snapshot_id is null then return new; end if;
  select snapshot.source_ref_key into strict published_ref
  from public.snapshots snapshot where snapshot.id = new.current_snapshot_id;
  select ref.source_ref into default_ref
  from public.cloud_project_refs ref
  where ref.cloud_project_id = new.id and ref.is_default;

  if default_ref is null then
    insert into public.cloud_project_refs(
      cloud_project_id, source_ref, is_default, current_snapshot_id
    ) values (new.id, published_ref, true, new.current_snapshot_id)
    on conflict (cloud_project_id, source_ref) do update
    set is_default = true, current_snapshot_id = excluded.current_snapshot_id,
        deleted_at = null, updated_at = now();
    return new;
  end if;

  insert into public.cloud_project_refs(
    cloud_project_id, source_ref, is_default, current_snapshot_id
  ) values (new.id, published_ref, false, new.current_snapshot_id)
  on conflict (cloud_project_id, source_ref) do update
  set current_snapshot_id = excluded.current_snapshot_id,
      deleted_at = null, updated_at = now();

  if published_ref <> default_ref then
    new.current_snapshot_id := old.current_snapshot_id;
  end if;
  return new;
end;
$$;
create trigger cloud_projects_route_snapshot_pointer
before update of current_snapshot_id on public.cloud_projects
for each row when (new.current_snapshot_id is distinct from old.current_snapshot_id)
execute function public.route_snapshot_current_pointer();
revoke all on function public.route_snapshot_current_pointer() from public;

create function public.list_project_refs(p_target_project_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare result jsonb;
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'sourceRef', ref.source_ref,
    'isDefault', ref.is_default,
    'currentSnapshotId', ref.current_snapshot_id,
    'deleted', ref.deleted_at is not null,
    'updatedAt', ref.updated_at,
    'firstPageId', (select page.page_id from public.snapshot_pages page where page.snapshot_id = ref.current_snapshot_id order by page.title, page.page_id limit 1),
    'firstPageSlug', (select page.slug from public.snapshot_pages page where page.snapshot_id = ref.current_snapshot_id order by page.title, page.page_id limit 1)
  ) order by ref.is_default desc, ref.source_ref), '[]'::jsonb)
  into result
  from public.cloud_project_refs ref where ref.cloud_project_id = p_target_project_id;
  return result;
end;
$$;

create function public.archive_project_ref(p_target_project_id uuid, p_source_ref text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare normalized text := public.normalize_source_ref(p_source_ref);
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;
  if exists (
    select 1 from public.cloud_project_refs ref
    where ref.cloud_project_id = p_target_project_id
      and ref.source_ref = normalized and ref.is_default
  ) then raise exception 'default ref cannot be archived' using errcode = '42501'; end if;
  update public.cloud_project_refs
  set current_snapshot_id = null, deleted_at = now(), updated_at = now()
  where cloud_project_id = p_target_project_id and source_ref = normalized;
end;
$$;

create or replace function public.get_snapshot_wiki(
  p_target_project_id uuid,
  p_snapshot_id uuid,
  p_page_key text
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select public.build_hosted_snapshot_wiki(p_target_project_id, p_snapshot_id, p_page_key)
    || jsonb_build_object(
      'isCurrent', coalesce(ref.current_snapshot_id = p_snapshot_id, false),
      'isDefaultRef', ref.is_default,
      'sourceRefCurrent', coalesce(ref.current_snapshot_id = p_snapshot_id and ref.deleted_at is null, false)
    )
  from public.snapshots snapshot
  join public.cloud_project_refs ref
    on ref.cloud_project_id = snapshot.cloud_project_id
    and ref.source_ref = snapshot.source_ref_key
  where snapshot.id = p_snapshot_id and snapshot.cloud_project_id = p_target_project_id;
$$;

create or replace function public.get_hosted_wiki(
  p_target_project_id uuid,
  p_page_key text
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select public.get_snapshot_wiki(
    p_target_project_id,
    ref.current_snapshot_id,
    p_page_key
  )
  from public.cloud_project_refs ref
  where ref.cloud_project_id = p_target_project_id
    and ref.is_default and ref.deleted_at is null;
$$;

create or replace function public.list_project_snapshots(p_target_project_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare result jsonb;
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', snapshot.id, 'sourceRepository', snapshot.source_repository,
    'sourceRef', snapshot.source_ref_key, 'sourceCommitSha', snapshot.source_commit_sha,
    'wikiRevision', snapshot.wiki_revision, 'publishedAt', snapshot.created_at,
    'isCurrent', snapshot.id = ref.current_snapshot_id and ref.deleted_at is null,
    'isDefaultRef', ref.is_default,
    'firstPageId', (select page.page_id from public.snapshot_pages page where page.snapshot_id = snapshot.id order by page.title, page.page_id limit 1),
    'firstPageSlug', (select page.slug from public.snapshot_pages page where page.snapshot_id = snapshot.id order by page.title, page.page_id limit 1),
    'pageCount', (select count(*) from public.snapshot_pages page where page.snapshot_id = snapshot.id),
    'assetCount', (select count(*) from public.snapshot_assets asset where asset.snapshot_id = snapshot.id)
  ) order by ref.is_default desc, snapshot.source_ref_key, snapshot.created_at desc, snapshot.id), '[]'::jsonb)
  into result
  from public.snapshots snapshot
  join public.cloud_project_refs ref
    on ref.cloud_project_id = snapshot.cloud_project_id and ref.source_ref = snapshot.source_ref_key
  where snapshot.cloud_project_id = p_target_project_id and snapshot.manifest is not null;
  return result;
end;
$$;

revoke all on function public.list_project_refs(uuid) from public;
revoke all on function public.archive_project_ref(uuid, text) from public;
grant execute on function public.list_project_refs(uuid) to authenticated;
grant execute on function public.archive_project_ref(uuid, text) to authenticated;
