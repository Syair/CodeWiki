-- COD-83: deterministic search over one authorized immutable snapshot.

create function public.search_project_snapshot(
  p_target_project_id uuid,
  p_snapshot_id uuid,
  p_query text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  selected_snapshot public.snapshots%rowtype;
  normalized_query text := lower(btrim(p_query));
  routing_map jsonb;
  page_results jsonb;
  capability_results jsonb;
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  if char_length(normalized_query) < 2 or char_length(normalized_query) > 200 then
    raise exception 'search query must contain 2 to 200 characters' using errcode = '22023';
  end if;
  select snapshot.* into selected_snapshot
  from public.snapshots snapshot
  where snapshot.id = p_snapshot_id
    and snapshot.cloud_project_id = p_target_project_id;
  if not found then raise exception 'snapshot not found' using errcode = '22023'; end if;
  select blob.text_content::jsonb into routing_map
  from public.content_blobs blob where blob.sha256 = selected_snapshot.routing_map_sha256;

  select coalesce(jsonb_agg(jsonb_build_object(
    'pageId', ranked.page_id,
    'slug', ranked.slug,
    'title', ranked.title,
    'pageType', ranked.page_type,
    'score', ranked.score,
    'snippet', left(regexp_replace(ranked.mdx, E'\\s+', ' ', 'g'), 240)
  ) order by ranked.score desc, ranked.title, ranked.page_id), '[]'::jsonb)
  into page_results
  from (
    select page.page_id, page.slug, page.title, coalesce(blob.text_content, page.mdx) as mdx,
      coalesce(map_page->>'type', 'flow') as page_type,
      (case
        when lower(page.title) = normalized_query then 100
        when lower(page.title) like normalized_query || '%' then 80
        when lower(page.title) like '%' || normalized_query || '%' then 60
        else 0 end
      + ts_rank_cd(
          to_tsvector('simple', page.title || ' ' || coalesce(blob.text_content, page.mdx, '')),
          plainto_tsquery('simple', normalized_query)
        ) * 20)::numeric(8,3) as score
    from public.snapshot_pages page
    left join public.content_blobs blob on blob.sha256 = page.content_sha256
    left join lateral (
      select entry as map_page
      from jsonb_array_elements(coalesce(routing_map->'pages', '[]'::jsonb)) entry
      where entry->>'id' = page.page_id limit 1
    ) mapped on true
    where page.snapshot_id = selected_snapshot.id
      and (
        lower(page.title) like '%' || normalized_query || '%'
        or to_tsvector('simple', page.title || ' ' || coalesce(blob.text_content, page.mdx, ''))
          @@ plainto_tsquery('simple', normalized_query)
      )
    order by score desc, page.title, page.page_id
    limit 20
  ) ranked;

  select coalesce(jsonb_agg(jsonb_build_object(
    'pageId', result.page_id,
    'slug', result.slug,
    'pageTitle', result.page_title,
    'purpose', result.capability->>'purpose',
    'symbol', result.capability->>'symbol',
    'path', result.capability->>'path',
    'reuseStatus', result.capability->>'status',
    'score', result.score
  ) order by result.score desc, result.page_title, result.capability->>'path', result.capability->>'symbol'), '[]'::jsonb)
  into capability_results
  from (
    select page->>'id' as page_id, page->>'slug' as slug, page->>'title' as page_title,
      capability,
      case
        when lower(capability->>'symbol') = normalized_query then 100
        when lower(capability->>'purpose') like '%' || normalized_query || '%' then 80
        when lower(capability->>'symbol') like '%' || normalized_query || '%' then 70
        when lower(capability->>'path') like '%' || normalized_query || '%' then 60
        else 40
      end as score
    from jsonb_array_elements(coalesce(routing_map->'pages', '[]'::jsonb)) page
    cross join lateral jsonb_array_elements(coalesce(page->'capabilities', '[]'::jsonb)) capability
    where lower(concat_ws(' ', capability->>'purpose', capability->>'symbol', capability->>'path', capability->>'status'))
      like '%' || normalized_query || '%'
    order by score desc, page_title
    limit 20
  ) result;

  return jsonb_build_object(
    'snapshotId', selected_snapshot.id,
    'wikiRevision', selected_snapshot.wiki_revision,
    'pageResults', page_results,
    'capabilityResults', capability_results
  );
end;
$$;

revoke all on function public.search_project_snapshot(uuid, uuid, text) from public;
grant execute on function public.search_project_snapshot(uuid, uuid, text) to authenticated;
