-- COD-88: deduplicated workspace storage metering and transactional quotas.

create table public.workspace_storage_quotas (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  storage_limit_bytes bigint not null default 1048576 check (storage_limit_bytes > 0),
  snapshot_limit integer not null default 100 check (snapshot_limit > 0),
  warning_percent integer not null default 80 check (warning_percent between 1 and 99),
  updated_at timestamptz not null default now()
);

alter table public.workspace_storage_quotas enable row level security;
revoke all on public.workspace_storage_quotas from anon, authenticated;

insert into public.workspace_storage_quotas(workspace_id)
select id from public.workspaces
on conflict (workspace_id) do nothing;

create function public.seed_workspace_storage_quota()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.workspace_storage_quotas(workspace_id) values (new.id);
  return new;
end;
$$;

create trigger workspaces_seed_storage_quota
after insert on public.workspaces
for each row execute function public.seed_workspace_storage_quota();
revoke all on function public.seed_workspace_storage_quota() from public;

create function public.calculate_workspace_storage_usage(p_workspace_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with workspace_snapshots as (
    select snapshot.id, snapshot.routing_map_sha256
    from public.snapshots snapshot
    join public.cloud_projects project on project.id = snapshot.cloud_project_id
    where project.workspace_id = p_workspace_id
  ),
  page_digests as (
    select distinct page.content_sha256 as sha256
    from public.snapshot_pages page
    join workspace_snapshots snapshot on snapshot.id = page.snapshot_id
  ),
  asset_digests as (
    select distinct asset.content_sha256 as sha256
    from public.snapshot_assets asset
    join workspace_snapshots snapshot on snapshot.id = asset.snapshot_id
  ),
  routing_digests as (
    select distinct routing_map_sha256 as sha256
    from workspace_snapshots
    where routing_map_sha256 is not null
  ),
  all_digests as (
    select sha256 from page_digests
    union
    select sha256 from asset_digests
    union
    select sha256 from routing_digests
  ),
  measured as (
    select
      (select count(*)::integer from workspace_snapshots) as snapshot_count,
      (select count(*)::integer from public.snapshot_pages page join workspace_snapshots snapshot on snapshot.id = page.snapshot_id) as page_count,
      (select count(*)::integer from public.snapshot_assets asset join workspace_snapshots snapshot on snapshot.id = asset.snapshot_id) as asset_count,
      coalesce((select sum(blob.byte_length)::bigint from public.content_blobs blob join all_digests digest on digest.sha256 = blob.sha256), 0) as used_bytes,
      coalesce((select sum(blob.byte_length)::bigint from public.content_blobs blob join page_digests digest on digest.sha256 = blob.sha256), 0) as page_bytes,
      coalesce((select sum(blob.byte_length)::bigint from public.content_blobs blob join asset_digests digest on digest.sha256 = blob.sha256), 0) as asset_bytes,
      coalesce((select sum(blob.byte_length)::bigint from public.content_blobs blob join routing_digests digest on digest.sha256 = blob.sha256), 0) as routing_bytes
  )
  select jsonb_build_object(
    'workspaceId', quota.workspace_id,
    'usedBytes', measured.used_bytes,
    'pageBytes', measured.page_bytes,
    'assetBytes', measured.asset_bytes,
    'routingBytes', measured.routing_bytes,
    'snapshotCount', measured.snapshot_count,
    'pageCount', measured.page_count,
    'assetCount', measured.asset_count,
    'storageLimitBytes', quota.storage_limit_bytes,
    'snapshotLimit', quota.snapshot_limit,
    'warningPercent', quota.warning_percent,
    'warning', measured.used_bytes * 100 >= quota.storage_limit_bytes * quota.warning_percent
      or measured.snapshot_count * 100 >= quota.snapshot_limit * quota.warning_percent,
    'hardLimitReached', measured.used_bytes >= quota.storage_limit_bytes
      or measured.snapshot_count >= quota.snapshot_limit
  )
  from public.workspace_storage_quotas quota
  cross join measured
  where quota.workspace_id = p_workspace_id;
$$;

revoke all on function public.calculate_workspace_storage_usage(uuid) from public;

create function public.get_workspace_storage_usage(p_target_project_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare target_workspace_id uuid;
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;
  select workspace_id into strict target_workspace_id
  from public.cloud_projects where id = p_target_project_id;
  return public.calculate_workspace_storage_usage(target_workspace_id);
end;
$$;

create function public.enforce_workspace_storage_quota()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare usage jsonb;
begin
  usage := public.calculate_workspace_storage_usage(new.workspace_id);
  if (usage->>'usedBytes')::bigint > (usage->>'storageLimitBytes')::bigint then
    raise exception 'workspace storage quota exceeded (% of % bytes)',
      usage->>'usedBytes', usage->>'storageLimitBytes'
      using errcode = 'P0001', hint = 'Delete retained snapshots or upgrade the workspace.';
  end if;
  if (usage->>'snapshotCount')::integer > (usage->>'snapshotLimit')::integer then
    raise exception 'workspace retained snapshot quota exceeded (% of % snapshots)',
      usage->>'snapshotCount', usage->>'snapshotLimit'
      using errcode = 'P0001', hint = 'Delete retained snapshots or upgrade the workspace.';
  end if;
  return new;
end;
$$;

create trigger cloud_projects_enforce_storage_quota
after update of current_snapshot_id on public.cloud_projects
for each row execute function public.enforce_workspace_storage_quota();
revoke all on function public.enforce_workspace_storage_quota() from public;

create function public.delete_retained_snapshot(
  p_target_project_id uuid,
  p_snapshot_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare target_workspace_id uuid;
declare deleted_blob_total integer;
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;
  select workspace_id into strict target_workspace_id
  from public.cloud_projects where id = p_target_project_id;
  if not exists (
    select 1 from public.snapshots
    where id = p_snapshot_id and cloud_project_id = p_target_project_id
  ) then raise exception 'snapshot not found' using errcode = 'P0002'; end if;
  if exists (
    select 1 from public.cloud_projects
    where id = p_target_project_id and current_snapshot_id = p_snapshot_id
  ) or exists (
    select 1 from public.cloud_project_refs
    where cloud_project_id = p_target_project_id
      and current_snapshot_id = p_snapshot_id
      and deleted_at is null
  ) then
    raise exception 'current snapshot cannot be deleted' using errcode = '22023';
  end if;

  update public.cloud_project_refs
  set current_snapshot_id = null, updated_at = now()
  where cloud_project_id = p_target_project_id
    and current_snapshot_id = p_snapshot_id
    and deleted_at is not null;
  delete from public.snapshots
  where id = p_snapshot_id and cloud_project_id = p_target_project_id;

  delete from public.content_blobs blob
  where not exists (select 1 from public.snapshot_pages page where page.content_sha256 = blob.sha256)
    and not exists (select 1 from public.snapshot_assets asset where asset.content_sha256 = blob.sha256)
    and not exists (select 1 from public.snapshots snapshot where snapshot.routing_map_sha256 = blob.sha256)
    and not exists (select 1 from public.review_threads thread where thread.page_content_sha256 = blob.sha256)
    and not exists (select 1 from public.page_reviews review where review.page_content_sha256 = blob.sha256);
  get diagnostics deleted_blob_total = row_count;

  return public.calculate_workspace_storage_usage(target_workspace_id)
    || jsonb_build_object(
      'deletedSnapshotId', p_snapshot_id,
      'deletedOrphanBlobCount', deleted_blob_total
    );
end;
$$;

revoke all on function public.get_workspace_storage_usage(uuid) from public;
revoke all on function public.delete_retained_snapshot(uuid, uuid) from public;
grant execute on function public.get_workspace_storage_usage(uuid) to authenticated;
grant execute on function public.delete_retained_snapshot(uuid, uuid) to authenticated;
