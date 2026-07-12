-- COD-85: deterministic search across only the projects auth.uid() may read.

create function public.search_authorized_projects(
  p_query text,
  p_project_id uuid default null,
  p_page_type text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  normalized_query text := lower(btrim(p_query));
  page_results jsonb;
  capability_results jsonb;
begin
  if auth.uid() is null then raise exception 'authentication required' using errcode = '42501'; end if;
  if char_length(normalized_query) < 2 or char_length(normalized_query) > 200 then
    raise exception 'search query must contain 2 to 200 characters' using errcode = '22023';
  end if;

  with accessible as (
    select project.id as project_id, project.name as project_name,
      snapshot.id as snapshot_id, snapshot.source_ref_key, snapshot.source_commit_sha,
      snapshot.wiki_revision, snapshot.routing_map_sha256
    from public.cloud_projects project
    join public.cloud_project_refs ref
      on ref.cloud_project_id = project.id and ref.is_default
      and ref.deleted_at is null and ref.current_snapshot_id is not null
    join public.snapshots snapshot on snapshot.id = ref.current_snapshot_id
    where public.can_read_cloud_project(project.id)
      and (p_project_id is null or project.id = p_project_id)
  ), ranked as (
    select accessible.*, page.page_id, page.slug, page.title,
      coalesce(map_page->>'type', 'flow') as page_type,
      coalesce(blob.text_content, page.mdx, '') as mdx,
      (case
        when lower(page.title) = normalized_query then 100
        when lower(page.title) like normalized_query || '%' then 80
        when lower(page.title) like '%' || normalized_query || '%' then 60
        else 0 end
      + ts_rank_cd(
        to_tsvector('simple', page.title || ' ' || coalesce(blob.text_content, page.mdx, '')),
        plainto_tsquery('simple', normalized_query)
      ) * 20)::numeric(8,3) as score
    from accessible
    join public.snapshot_pages page on page.snapshot_id = accessible.snapshot_id
    left join public.content_blobs blob on blob.sha256 = page.content_sha256
    left join public.content_blobs map_blob on map_blob.sha256 = accessible.routing_map_sha256
    left join lateral (
      select entry as map_page
      from jsonb_array_elements(coalesce(map_blob.text_content::jsonb->'pages', '[]'::jsonb)) entry
      where entry->>'id' = page.page_id limit 1
    ) mapped on true
    where (p_page_type is null or map_page->>'type' = p_page_type)
      and (
        lower(page.title) like '%' || normalized_query || '%'
        or to_tsvector('simple', page.title || ' ' || coalesce(blob.text_content, page.mdx, ''))
          @@ plainto_tsquery('simple', normalized_query)
      )
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'projectId', ranked.project_id, 'projectName', ranked.project_name,
    'snapshotId', ranked.snapshot_id, 'sourceRef', ranked.source_ref_key,
    'sourceCommitSha', ranked.source_commit_sha, 'wikiRevision', ranked.wiki_revision,
    'pageId', ranked.page_id, 'slug', ranked.slug, 'title', ranked.title,
    'pageType', ranked.page_type, 'score', ranked.score,
    'snippet', left(regexp_replace(ranked.mdx, E'\\s+', ' ', 'g'), 240)
  ) order by ranked.score desc, ranked.project_name, ranked.title, ranked.page_id), '[]'::jsonb)
  into page_results from (select * from ranked order by score desc limit 50) ranked;

  with accessible as (
    select project.id as project_id, project.name as project_name,
      snapshot.id as snapshot_id, snapshot.source_ref_key, snapshot.source_commit_sha,
      snapshot.wiki_revision, map_blob.text_content::jsonb as routing_map
    from public.cloud_projects project
    join public.cloud_project_refs ref
      on ref.cloud_project_id = project.id and ref.is_default
      and ref.deleted_at is null and ref.current_snapshot_id is not null
    join public.snapshots snapshot on snapshot.id = ref.current_snapshot_id
    join public.content_blobs map_blob on map_blob.sha256 = snapshot.routing_map_sha256
    where public.can_read_cloud_project(project.id)
      and (p_project_id is null or project.id = p_project_id)
  ), matches as (
    select accessible.*, page->>'id' as page_id, page->>'slug' as slug,
      page->>'title' as page_title, page->>'type' as page_type, capability,
      case
        when lower(capability->>'symbol') = normalized_query then 100
        when lower(capability->>'purpose') like '%' || normalized_query || '%' then 80
        when lower(capability->>'symbol') like '%' || normalized_query || '%' then 70
        when lower(capability->>'path') like '%' || normalized_query || '%' then 60
        else 40 end as score
    from accessible
    cross join lateral jsonb_array_elements(coalesce(accessible.routing_map->'pages', '[]'::jsonb)) page
    cross join lateral jsonb_array_elements(coalesce(page->'capabilities', '[]'::jsonb)) capability
    where (p_page_type is null or page->>'type' = p_page_type)
      and lower(concat_ws(' ', capability->>'purpose', capability->>'symbol', capability->>'path', capability->>'status'))
        like '%' || normalized_query || '%'
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'projectId', matches.project_id, 'projectName', matches.project_name,
    'snapshotId', matches.snapshot_id, 'sourceRef', matches.source_ref_key,
    'sourceCommitSha', matches.source_commit_sha, 'wikiRevision', matches.wiki_revision,
    'pageId', matches.page_id, 'slug', matches.slug, 'pageTitle', matches.page_title,
    'pageType', matches.page_type, 'purpose', matches.capability->>'purpose',
    'symbol', matches.capability->>'symbol', 'path', matches.capability->>'path',
    'reuseStatus', matches.capability->>'status', 'score', matches.score
  ) order by matches.score desc, matches.project_name, matches.page_title), '[]'::jsonb)
  into capability_results from (select * from matches order by score desc limit 50) matches;

  return jsonb_build_object(
    'pageResults', page_results,
    'capabilityResults', capability_results
  );
end;
$$;

revoke all on function public.search_authorized_projects(text, uuid, text) from public;
grant execute on function public.search_authorized_projects(text, uuid, text) to authenticated;
