-- COD-78: one owner-authorized payload for a complete hosted reader render.
-- Private MDX and Routing map bytes never receive direct table/blob grants.

create function public.get_hosted_wiki(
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
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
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

  -- COD-75 one-Page snapshots predate complete Routing maps. Keep their
  -- hosted link readable with a minimal navigation contract.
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

revoke all on function public.get_hosted_wiki(uuid, text) from public;
grant execute on function public.get_hosted_wiki(uuid, text) to authenticated;
