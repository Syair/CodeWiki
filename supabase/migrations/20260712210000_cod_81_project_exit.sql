-- COD-81: owner-only portable export and explicit, audited project deletion.

create table public.cloud_project_deletion_audits (
  id uuid primary key default gen_random_uuid(),
  cloud_project_id uuid not null,
  workspace_id uuid not null,
  project_name text not null,
  requested_by uuid references auth.users(id) on delete set null,
  snapshot_count integer not null,
  page_count integer not null,
  asset_count integer not null,
  review_thread_count integer not null,
  deleted_at timestamptz not null default now(),
  completed_at timestamptz
);

create index cloud_project_deletion_audits_requester_idx
  on public.cloud_project_deletion_audits(requested_by, deleted_at desc);

alter table public.cloud_project_deletion_audits enable row level security;
revoke all on public.cloud_project_deletion_audits from anon, authenticated;

create function public.export_cloud_project(p_target_project_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  target_project public.cloud_projects%rowtype;
begin
  if auth.uid() is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;

  select * into strict target_project
  from public.cloud_projects project
  where project.id = p_target_project_id;

  return jsonb_build_object(
    'format', 'codewiki-cloud-project-export',
    'formatVersion', 1,
    'exportedAt', now(),
    'project', jsonb_build_object(
      'id', target_project.id,
      'workspaceId', target_project.workspace_id,
      'name', target_project.name,
      'createdAt', target_project.created_at,
      'currentSnapshotId', target_project.current_snapshot_id
    ),
    'snapshots', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', snapshot.id,
          'sourceRevision', jsonb_build_object(
            'repository', snapshot.source_repository,
            'ref', snapshot.source_ref_key,
            'commitSha', snapshot.source_commit_sha
          ),
          'wikiRevision', snapshot.wiki_revision,
          'schemaVersion', snapshot.schema_version,
          'createdAt', snapshot.created_at,
          'manifest', snapshot.manifest,
          'routingMap', jsonb_build_object(
            'contentSha256', snapshot.routing_map_sha256,
            'json', routing_blob.text_content
          ),
          'pages', coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'id', page.page_id,
                'slug', page.slug,
                'title', page.title,
                'contentSha256', page.content_sha256,
                'mdx', coalesce(page_blob.text_content, page.mdx)
              ) order by page.page_id
            )
            from public.snapshot_pages page
            left join public.content_blobs page_blob on page_blob.sha256 = page.content_sha256
            where page.snapshot_id = snapshot.id
          ), '[]'::jsonb),
          'assets', coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'path', asset.path,
                'mediaType', asset.media_type,
                'contentSha256', asset.content_sha256,
                'byteLength', asset_blob.byte_length,
                'base64', encode(asset_blob.binary_content, 'base64')
              ) order by asset.path
            )
            from public.snapshot_assets asset
            join public.content_blobs asset_blob on asset_blob.sha256 = asset.content_sha256
            where asset.snapshot_id = snapshot.id
          ), '[]'::jsonb)
        ) order by snapshot.created_at, snapshot.id
      )
      from public.snapshots snapshot
      left join public.content_blobs routing_blob on routing_blob.sha256 = snapshot.routing_map_sha256
      where snapshot.cloud_project_id = target_project.id
    ), '[]'::jsonb),
    'collaboration', jsonb_build_object(
      'members', coalesce((
        select jsonb_agg(jsonb_build_object(
          'userId', member.user_id,
          'email', member_user.email,
          'role', member.role,
          'createdAt', member.created_at
        ) order by member.created_at, member.user_id)
        from public.cloud_project_members member
        join auth.users member_user on member_user.id = member.user_id
        where member.cloud_project_id = target_project.id
      ), '[]'::jsonb),
      'invitations', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', invitation.id,
          'email', invitation.email,
          'role', invitation.role,
          'status', invitation.status,
          'createdAt', invitation.created_at,
          'acceptedAt', invitation.accepted_at,
          'revokedAt', invitation.revoked_at
        ) order by invitation.created_at, invitation.id)
        from public.cloud_project_invitations invitation
        where invitation.cloud_project_id = target_project.id
      ), '[]'::jsonb),
      'reviewThreads', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', thread.id,
          'snapshotId', thread.snapshot_id,
          'pageId', thread.page_id,
          'pageContentSha256', thread.page_content_sha256,
          'anchorType', thread.anchor_type,
          'anchorKey', thread.anchor_key,
          'anchorLabel', thread.anchor_label,
          'createdBy', thread.created_by,
          'resolvedAt', thread.resolved_at,
          'resolvedBy', thread.resolved_by,
          'createdAt', thread.created_at,
          'updatedAt', thread.updated_at,
          'comments', coalesce((
            select jsonb_agg(jsonb_build_object(
              'id', comment.id,
              'authorId', comment.author_id,
              'authorEmail', comment_user.email,
              'body', comment.body,
              'createdAt', comment.created_at
            ) order by comment.created_at, comment.id)
            from public.review_comments comment
            join auth.users comment_user on comment_user.id = comment.author_id
            where comment.thread_id = thread.id
          ), '[]'::jsonb)
        ) order by thread.created_at, thread.id)
        from public.review_threads thread
        where thread.cloud_project_id = target_project.id
      ), '[]'::jsonb),
      'pageReviews', coalesce((
        select jsonb_agg(jsonb_build_object(
          'snapshotId', review.snapshot_id,
          'pageId', review.page_id,
          'pageContentSha256', review.page_content_sha256,
          'userId', review.user_id,
          'userEmail', review_user.email,
          'reviewedAt', review.reviewed_at
        ) order by review.reviewed_at, review.snapshot_id, review.page_id, review.user_id)
        from public.page_reviews review
        join public.snapshots snapshot on snapshot.id = review.snapshot_id
        join auth.users review_user on review_user.id = review.user_id
        where snapshot.cloud_project_id = target_project.id
      ), '[]'::jsonb)
    )
  );
end;
$$;

create function public.delete_cloud_project(
  p_target_project_id uuid,
  p_confirmation text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  target_project public.cloud_projects%rowtype;
  audit_id uuid;
  snapshot_total integer;
  page_total integer;
  asset_total integer;
  review_thread_total integer;
  deleted_blob_total integer;
  completed timestamptz;
begin
  if caller_id is null or not public.is_cloud_project_owner(p_target_project_id) then
    raise exception 'project owner access required' using errcode = '42501';
  end if;

  select * into strict target_project
  from public.cloud_projects project
  where project.id = p_target_project_id
  for update;

  if p_confirmation is distinct from 'DELETE ' || target_project.name then
    raise exception 'type DELETE % to confirm project deletion', target_project.name
      using errcode = '22023';
  end if;

  select count(*)::integer into snapshot_total
  from public.snapshots where cloud_project_id = target_project.id;
  select count(*)::integer into page_total
  from public.snapshot_pages page
  join public.snapshots snapshot on snapshot.id = page.snapshot_id
  where snapshot.cloud_project_id = target_project.id;
  select count(*)::integer into asset_total
  from public.snapshot_assets asset
  join public.snapshots snapshot on snapshot.id = asset.snapshot_id
  where snapshot.cloud_project_id = target_project.id;
  select count(*)::integer into review_thread_total
  from public.review_threads where cloud_project_id = target_project.id;

  insert into public.cloud_project_deletion_audits(
    cloud_project_id, workspace_id, project_name, requested_by,
    snapshot_count, page_count, asset_count, review_thread_count
  ) values (
    target_project.id, target_project.workspace_id, target_project.name, caller_id,
    snapshot_total, page_total, asset_total, review_thread_total
  ) returning id into audit_id;

  -- Cascades synchronously revoke members and remove snapshots, assets,
  -- reviews, invitations, notifications, source refs, and their indexes.
  delete from public.cloud_projects where id = target_project.id;

  -- Content blobs are shared by digest. Delete only blobs no surviving project
  -- references; identical content used elsewhere remains intact.
  delete from public.content_blobs blob
  where not exists (select 1 from public.snapshot_pages page where page.content_sha256 = blob.sha256)
    and not exists (select 1 from public.snapshot_assets asset where asset.content_sha256 = blob.sha256)
    and not exists (select 1 from public.snapshots snapshot where snapshot.routing_map_sha256 = blob.sha256)
    and not exists (select 1 from public.review_threads thread where thread.page_content_sha256 = blob.sha256)
    and not exists (select 1 from public.page_reviews review where review.page_content_sha256 = blob.sha256);
  get diagnostics deleted_blob_total = row_count;

  completed := now();
  update public.cloud_project_deletion_audits
  set completed_at = completed
  where id = audit_id;

  return jsonb_build_object(
    'auditId', audit_id,
    'projectId', target_project.id,
    'projectName', target_project.name,
    'deletedAt', completed,
    'snapshotCount', snapshot_total,
    'pageCount', page_total,
    'assetCount', asset_total,
    'reviewThreadCount', review_thread_total,
    'deletedOrphanBlobCount', deleted_blob_total,
    'status', 'completed'
  );
end;
$$;

create function public.get_cloud_project_deletion_audit(p_audit_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'auditId', audit.id,
    'projectId', audit.cloud_project_id,
    'projectName', audit.project_name,
    'deletedAt', audit.deleted_at,
    'completedAt', audit.completed_at,
    'snapshotCount', audit.snapshot_count,
    'pageCount', audit.page_count,
    'assetCount', audit.asset_count,
    'reviewThreadCount', audit.review_thread_count,
    'status', case when audit.completed_at is null then 'pending' else 'completed' end
  )
  from public.cloud_project_deletion_audits audit
  where audit.id = p_audit_id and audit.requested_by = auth.uid();
$$;

revoke all on function public.export_cloud_project(uuid) from public;
revoke all on function public.delete_cloud_project(uuid, text) from public;
revoke all on function public.get_cloud_project_deletion_audit(uuid) from public;
grant execute on function public.export_cloud_project(uuid) to authenticated;
grant execute on function public.delete_cloud_project(uuid, text) to authenticated;
grant execute on function public.get_cloud_project_deletion_audit(uuid) to authenticated;
