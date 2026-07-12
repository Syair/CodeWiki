-- COD-77: complete, content-addressed, atomic wiki snapshots.

create table public.content_blobs (
  sha256 text primary key check (sha256 ~ '^[0-9a-f]{64}$'),
  media_type text not null check (char_length(media_type) between 1 and 120),
  byte_length integer not null check (byte_length >= 0),
  text_content text,
  binary_content bytea,
  created_at timestamptz not null default now(),
  check ((text_content is null) <> (binary_content is null))
);

alter table public.content_blobs enable row level security;
revoke all on public.content_blobs from anon, authenticated;

-- Backfill any COD-75 tracer Pages before making their digest a blob FK.
insert into public.content_blobs(sha256, media_type, byte_length, text_content)
select distinct
  page.content_sha256,
  'text/mdx; charset=utf-8',
  octet_length(convert_to(page.mdx, 'utf8')),
  page.mdx
from public.snapshot_pages page
on conflict (sha256) do nothing;

alter table public.snapshot_pages alter column mdx drop not null;
alter table public.snapshot_pages
  add constraint snapshot_pages_content_blob_fk
  foreign key (content_sha256) references public.content_blobs(sha256) on delete restrict;

create function public.materialize_tracer_page_blob()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.mdx is null then return new; end if;
  if encode(extensions.digest(convert_to(new.mdx, 'utf8'), 'sha256'), 'hex') <> new.content_sha256 then
    raise exception 'Page digest mismatch for %', new.slug using errcode = '22023';
  end if;
  insert into public.content_blobs(sha256, media_type, byte_length, text_content)
  values (
    new.content_sha256,
    'text/mdx; charset=utf-8',
    octet_length(convert_to(new.mdx, 'utf8')),
    new.mdx
  ) on conflict (sha256) do nothing;
  return new;
end;
$$;

create trigger snapshot_pages_materialize_tracer_blob
before insert on public.snapshot_pages
for each row execute function public.materialize_tracer_page_blob();

revoke all on function public.materialize_tracer_page_blob() from public;

alter table public.snapshots
  add column manifest jsonb,
  add column routing_map_sha256 text references public.content_blobs(sha256) on delete restrict;

create table public.snapshot_assets (
  snapshot_id uuid not null references public.snapshots(id) on delete cascade,
  path text not null check (char_length(path) between 1 and 1024),
  media_type text not null,
  content_sha256 text not null references public.content_blobs(sha256) on delete restrict,
  primary key (snapshot_id, path)
);

alter table public.snapshot_assets enable row level security;
create policy snapshot_assets_owner_read on public.snapshot_assets
  for select to authenticated
  using (
    exists (
      select 1
      from public.snapshots snapshot
      where snapshot.id = snapshot_assets.snapshot_id
        and public.is_cloud_project_owner(snapshot.cloud_project_id)
    )
  );
revoke all on public.snapshot_assets from anon, authenticated;
grant select on public.snapshot_assets to authenticated;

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
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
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

create function public.publish_complete_snapshot(
  p_target_project_id uuid,
  p_source_repository text,
  p_source_ref text,
  p_source_commit_sha text,
  p_wiki_revision text,
  p_schema_version integer,
  p_manifest_json text,
  p_pages jsonb,
  p_routing_map_json text,
  p_routing_map_sha256 text,
  p_assets jsonb
)
returns table(
  snapshot_id uuid,
  created boolean,
  inserted_blobs integer,
  reused_blobs integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  parsed_manifest jsonb;
  expected_manifest_pages jsonb;
  expected_manifest_assets jsonb;
  item jsonb;
  item_bytes bytea;
  found_snapshot_id uuid;
  was_created boolean := false;
  inserted_count integer := 0;
  affected integer;
  total_blobs integer;
begin
  if caller_id is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;
  if p_source_commit_sha !~ '^[0-9a-f]{7,64}$'
    or p_wiki_revision !~ '^[0-9a-f]{64}$'
    or p_routing_map_sha256 !~ '^[0-9a-f]{64}$'
    or p_schema_version < 1 then
    raise exception 'invalid publication metadata' using errcode = '22023';
  end if;
  if jsonb_typeof(p_pages) <> 'array' or jsonb_array_length(p_pages) < 1 then
    raise exception 'complete snapshot requires at least one Page' using errcode = '22023';
  end if;
  if jsonb_typeof(p_assets) <> 'array' then
    raise exception 'assets must be an array' using errcode = '22023';
  end if;

  begin
    parsed_manifest := p_manifest_json::jsonb;
  exception when others then
    raise exception 'manifest is not valid JSON' using errcode = '22023';
  end;

  if encode(extensions.digest(convert_to(p_manifest_json, 'utf8'), 'sha256'), 'hex') <> p_wiki_revision then
    raise exception 'wiki revision does not match canonical manifest' using errcode = '22023';
  end if;
  if encode(extensions.digest(convert_to(p_routing_map_json, 'utf8'), 'sha256'), 'hex') <> p_routing_map_sha256 then
    raise exception 'Routing map digest mismatch' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', page->>'id',
      'slug', page->>'slug',
      'title', page->>'title',
      'contentSha256', page->>'contentSha256'
    ) order by page->>'id'
  ), '[]'::jsonb)
  into expected_manifest_pages
  from jsonb_array_elements(p_pages) page;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'path', asset->>'path',
      'mediaType', asset->>'mediaType',
      'byteLength', (asset->>'byteLength')::integer,
      'contentSha256', asset->>'contentSha256'
    ) order by asset->>'path'
  ), '[]'::jsonb)
  into expected_manifest_assets
  from jsonb_array_elements(p_assets) asset;

  if parsed_manifest->>'schemaVersion' <> p_schema_version::text
    or parsed_manifest->'pages' <> expected_manifest_pages
    or parsed_manifest->'assets' <> expected_manifest_assets
    or parsed_manifest->'routingMap'->>'contentSha256' <> p_routing_map_sha256 then
    raise exception 'manifest entries do not match publication payload' using errcode = '22023';
  end if;

  for item in select value from jsonb_array_elements(p_pages) loop
    if item->>'contentSha256' !~ '^[0-9a-f]{64}$'
      or encode(extensions.digest(convert_to(item->>'mdx', 'utf8'), 'sha256'), 'hex') <> item->>'contentSha256' then
      raise exception 'Page digest mismatch for %', item->>'slug' using errcode = '22023';
    end if;
    insert into public.content_blobs(
      sha256, media_type, byte_length, text_content
    ) values (
      item->>'contentSha256',
      'text/mdx; charset=utf-8',
      octet_length(convert_to(item->>'mdx', 'utf8')),
      item->>'mdx'
    ) on conflict (sha256) do nothing;
    get diagnostics affected = row_count;
    inserted_count := inserted_count + affected;
    if not exists (
      select 1 from public.content_blobs blob
      where blob.sha256 = item->>'contentSha256'
        and blob.text_content = item->>'mdx'
    ) then
      raise exception 'content digest collision for Page %', item->>'slug' using errcode = '23505';
    end if;
  end loop;

  insert into public.content_blobs(
    sha256, media_type, byte_length, text_content
  ) values (
    p_routing_map_sha256,
    'application/json',
    octet_length(convert_to(p_routing_map_json, 'utf8')),
    p_routing_map_json
  ) on conflict (sha256) do nothing;
  get diagnostics affected = row_count;
  inserted_count := inserted_count + affected;
  if not exists (
    select 1 from public.content_blobs blob
    where blob.sha256 = p_routing_map_sha256
      and blob.text_content = p_routing_map_json
  ) then
    raise exception 'content digest collision for Routing map' using errcode = '23505';
  end if;

  for item in select value from jsonb_array_elements(p_assets) loop
    if item->>'mediaType' not in ('image/png', 'image/jpeg', 'image/gif', 'image/webp')
      or item->>'path' like '/%'
      or item->>'path' like '%..%'
      or item->>'contentSha256' !~ '^[0-9a-f]{64}$' then
      raise exception 'invalid asset manifest entry for %', item->>'path' using errcode = '22023';
    end if;
    begin
      item_bytes := decode(item->>'base64', 'base64');
    exception when others then
      raise exception 'invalid base64 asset for %', item->>'path' using errcode = '22023';
    end;
    if octet_length(item_bytes) <> (item->>'byteLength')::integer
      or encode(extensions.digest(item_bytes, 'sha256'), 'hex') <> item->>'contentSha256' then
      raise exception 'asset digest mismatch for %', item->>'path' using errcode = '22023';
    end if;
    if (item->>'mediaType' = 'image/png' and encode(substring(item_bytes from 1 for 8), 'hex') <> '89504e470d0a1a0a')
      or (item->>'mediaType' = 'image/jpeg' and encode(substring(item_bytes from 1 for 3), 'hex') <> 'ffd8ff')
      or (item->>'mediaType' = 'image/gif' and convert_from(substring(item_bytes from 1 for 6), 'sql_ascii') not in ('GIF87a', 'GIF89a'))
      or (item->>'mediaType' = 'image/webp' and (
        convert_from(substring(item_bytes from 1 for 4), 'sql_ascii') <> 'RIFF'
        or convert_from(substring(item_bytes from 9 for 4), 'sql_ascii') <> 'WEBP'
      )) then
      raise exception 'asset bytes do not match media type for %', item->>'path' using errcode = '22023';
    end if;
    insert into public.content_blobs(
      sha256, media_type, byte_length, binary_content
    ) values (
      item->>'contentSha256', item->>'mediaType', octet_length(item_bytes), item_bytes
    ) on conflict (sha256) do nothing;
    get diagnostics affected = row_count;
    inserted_count := inserted_count + affected;
    if not exists (
      select 1 from public.content_blobs blob
      where blob.sha256 = item->>'contentSha256'
        and blob.binary_content = item_bytes
    ) then
      raise exception 'content digest collision for asset %', item->>'path' using errcode = '23505';
    end if;
  end loop;

  insert into public.snapshots(
    cloud_project_id,
    source_repository,
    source_ref,
    source_commit_sha,
    wiki_revision,
    schema_version,
    created_by,
    manifest,
    routing_map_sha256
  ) values (
    p_target_project_id,
    coalesce(p_source_repository, ''),
    p_source_ref,
    p_source_commit_sha,
    p_wiki_revision,
    p_schema_version,
    caller_id,
    parsed_manifest,
    p_routing_map_sha256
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

  if exists (
    select 1 from public.snapshots snapshot
    where snapshot.id = found_snapshot_id
      and (snapshot.manifest <> parsed_manifest or snapshot.routing_map_sha256 <> p_routing_map_sha256)
  ) then
    raise exception 'immutable snapshot metadata conflict' using errcode = '23505';
  end if;

  for item in select value from jsonb_array_elements(p_pages) loop
    insert into public.snapshot_pages(
      snapshot_id, page_id, slug, title, mdx, content_sha256
    ) values (
      found_snapshot_id,
      item->>'id',
      item->>'slug',
      item->>'title',
      null,
      item->>'contentSha256'
    ) on conflict on constraint snapshot_pages_pkey do nothing;
  end loop;

  for item in select value from jsonb_array_elements(p_assets) loop
    insert into public.snapshot_assets(snapshot_id, path, media_type, content_sha256)
    values (
      found_snapshot_id,
      item->>'path',
      item->>'mediaType',
      item->>'contentSha256'
    ) on conflict on constraint snapshot_assets_pkey do nothing;
  end loop;

  if (select count(*) from public.snapshot_pages page where page.snapshot_id = found_snapshot_id)
      <> jsonb_array_length(p_pages)
    or (select count(*) from public.snapshot_assets asset where asset.snapshot_id = found_snapshot_id)
      <> jsonb_array_length(p_assets) then
    raise exception 'snapshot entries conflict with immutable manifest' using errcode = '23505';
  end if;

  -- The only visibility switch. Every validation and insert above is in this
  -- same transaction; an exception or interrupted request leaves the previous
  -- current snapshot unchanged.
  update public.cloud_projects project
  set current_snapshot_id = found_snapshot_id
  where project.id = p_target_project_id;

  total_blobs := jsonb_array_length(p_pages) + jsonb_array_length(p_assets) + 1;
  return query select
    found_snapshot_id,
    was_created,
    inserted_count,
    greatest(total_blobs - inserted_count, 0);
end;
$$;

revoke all on function public.publish_complete_snapshot(
  uuid, text, text, text, text, integer, text, jsonb, text, text, jsonb
) from public;
grant execute on function public.publish_complete_snapshot(
  uuid, text, text, text, text, integer, text, jsonb, text, text, jsonb
) to authenticated;
