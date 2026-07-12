-- COD-82: authorized immutable snapshot history and exact-snapshot reads.

create function public.build_hosted_snapshot_wiki(
  p_target_project_id uuid,
  p_snapshot_id uuid,
  p_page_key text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  selected_snapshot public.snapshots%rowtype;
  selected_page public.snapshot_pages%rowtype;
  selected_mdx text;
  routing_map jsonb;
  page_id_from_key text;
  page_summaries jsonb;
  asset_summaries jsonb;
  current_snapshot_id uuid;
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  select project.current_snapshot_id into current_snapshot_id
  from public.cloud_projects project where project.id = p_target_project_id;
  select snapshot.* into selected_snapshot
  from public.snapshots snapshot
  where snapshot.id = p_snapshot_id
    and snapshot.cloud_project_id = p_target_project_id;
  if not found then return null; end if;

  page_id_from_key := substring(p_page_key from '.*--(.+)$');
  select page.* into selected_page
  from public.snapshot_pages page
  where page.snapshot_id = selected_snapshot.id
    and (page.page_id = p_page_key or page.page_id = page_id_from_key or page.slug = p_page_key)
  order by case when page.page_id = page_id_from_key then 0 when page.page_id = p_page_key then 1 else 2 end
  limit 1;
  if not found then return null; end if;

  select coalesce(selected_page.mdx, blob.text_content) into selected_mdx
  from public.content_blobs blob where blob.sha256 = selected_page.content_sha256;
  select blob.text_content::jsonb into routing_map
  from public.content_blobs blob where blob.sha256 = selected_snapshot.routing_map_sha256;
  if routing_map is null then
    select jsonb_build_object(
      'version', 4,
      'pages', jsonb_agg(jsonb_build_object(
        'id', page.page_id, 'slug', page.slug, 'path', page.slug || '.mdx',
        'url', '/wiki/' || page.slug || '--' || page.page_id,
        'title', page.title, 'type', 'flow', 'parent', null, 'provenance', null,
        'references', '[]'::jsonb, 'symbols', '[]'::jsonb, 'files', '[]'::jsonb,
        'lines', '[]'::jsonb, 'capabilities', '[]'::jsonb
      ) order by page.title, page.page_id),
      'byFile', '{}'::jsonb, 'bySymbol', '{}'::jsonb
    ) into routing_map
    from public.snapshot_pages page where page.snapshot_id = selected_snapshot.id;
  end if;

  select jsonb_agg(jsonb_build_object(
    'id', page.page_id, 'slug', page.slug, 'title', page.title,
    'parent', map_page->>'parent'
  ) order by page.title, page.page_id) into page_summaries
  from public.snapshot_pages page
  left join lateral (
    select entry as map_page
    from jsonb_array_elements(coalesce(routing_map->'pages', '[]'::jsonb)) entry
    where entry->>'id' = page.page_id limit 1
  ) mapped on true
  where page.snapshot_id = selected_snapshot.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'path', asset.path, 'mediaType', asset.media_type,
    'contentSha256', asset.content_sha256, 'byteLength', blob.byte_length
  ) order by asset.path), '[]'::jsonb) into asset_summaries
  from public.snapshot_assets asset
  join public.content_blobs blob on blob.sha256 = asset.content_sha256
  where asset.snapshot_id = selected_snapshot.id;

  return jsonb_build_object(
    'snapshotId', selected_snapshot.id,
    'isCurrent', selected_snapshot.id = current_snapshot_id,
    'publishedAt', selected_snapshot.created_at,
    'sourceRevision', jsonb_build_object(
      'repository', selected_snapshot.source_repository,
      'ref', selected_snapshot.source_ref,
      'commitSha', selected_snapshot.source_commit_sha
    ),
    'wikiRevision', selected_snapshot.wiki_revision,
    'page', jsonb_build_object(
      'id', selected_page.page_id, 'slug', selected_page.slug,
      'title', selected_page.title, 'mdx', selected_mdx,
      'contentSha256', selected_page.content_sha256
    ),
    'pages', coalesce(page_summaries, '[]'::jsonb),
    'assets', asset_summaries,
    'routingMap', coalesce(routing_map, '{}'::jsonb)
  );
end;
$$;

revoke all on function public.build_hosted_snapshot_wiki(uuid, uuid, text) from public;

create function public.list_project_snapshots(p_target_project_id uuid)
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
    'id', snapshot.id,
    'sourceRepository', snapshot.source_repository,
    'sourceRef', snapshot.source_ref,
    'sourceCommitSha', snapshot.source_commit_sha,
    'wikiRevision', snapshot.wiki_revision,
    'publishedAt', snapshot.created_at,
    'isCurrent', snapshot.id = project.current_snapshot_id,
    'firstPageId', (select page.page_id from public.snapshot_pages page where page.snapshot_id = snapshot.id order by page.title, page.page_id limit 1),
    'firstPageSlug', (select page.slug from public.snapshot_pages page where page.snapshot_id = snapshot.id order by page.title, page.page_id limit 1),
    'pageCount', (select count(*) from public.snapshot_pages page where page.snapshot_id = snapshot.id),
    'assetCount', (select count(*) from public.snapshot_assets asset where asset.snapshot_id = snapshot.id)
  ) order by snapshot.created_at desc, snapshot.id), '[]'::jsonb)
  into result
  from public.cloud_projects project
  join public.snapshots snapshot on snapshot.cloud_project_id = project.id
  where project.id = p_target_project_id
    and snapshot.manifest is not null;
  return result;
end;
$$;

create function public.get_snapshot_wiki(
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
  select public.build_hosted_snapshot_wiki(p_target_project_id, p_snapshot_id, p_page_key);
$$;

create function public.get_snapshot_asset(
  p_target_project_id uuid,
  p_snapshot_id uuid,
  p_path text
)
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
  select jsonb_build_object(
    'path', asset.path,
    'mediaType', asset.media_type,
    'contentSha256', asset.content_sha256,
    'base64', encode(blob.binary_content, 'base64')
  ) into result
  from public.snapshots snapshot
  join public.snapshot_assets asset on asset.snapshot_id = snapshot.id
  join public.content_blobs blob on blob.sha256 = asset.content_sha256
  where snapshot.id = p_snapshot_id
    and snapshot.cloud_project_id = p_target_project_id
    and asset.path = p_path;
  return result;
end;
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
  select public.build_hosted_snapshot_wiki(
    p_target_project_id,
    (select project.current_snapshot_id from public.cloud_projects project where project.id = p_target_project_id),
    p_page_key
  );
$$;

revoke all on function public.list_project_snapshots(uuid) from public;
revoke all on function public.get_snapshot_wiki(uuid, uuid, text) from public;
revoke all on function public.get_snapshot_asset(uuid, uuid, text) from public;
grant execute on function public.list_project_snapshots(uuid) to authenticated;
grant execute on function public.get_snapshot_wiki(uuid, uuid, text) to authenticated;
grant execute on function public.get_snapshot_asset(uuid, uuid, text) to authenticated;
