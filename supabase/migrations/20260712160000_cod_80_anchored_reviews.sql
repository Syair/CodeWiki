-- COD-80: immutable-revision review threads and per-user review state.

create table public.review_threads (
  id uuid primary key default gen_random_uuid(),
  cloud_project_id uuid not null references public.cloud_projects(id) on delete cascade,
  snapshot_id uuid not null references public.snapshots(id) on delete cascade,
  page_id text not null,
  page_content_sha256 text not null references public.content_blobs(sha256) on delete restrict,
  anchor_type text not null check (anchor_type in ('page', 'heading', 'citation')),
  anchor_key text not null check (char_length(anchor_key) between 1 and 1024),
  anchor_label text not null check (char_length(anchor_label) between 1 and 1024),
  created_by uuid not null references auth.users(id) on delete restrict,
  resolved_at timestamptz,
  resolved_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.review_comments (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.review_threads(id) on delete cascade,
  author_id uuid not null references auth.users(id) on delete restrict,
  body text not null check (char_length(btrim(body)) between 1 and 10000),
  created_at timestamptz not null default now()
);

create table public.page_reviews (
  snapshot_id uuid not null references public.snapshots(id) on delete cascade,
  page_id text not null,
  page_content_sha256 text not null references public.content_blobs(sha256) on delete restrict,
  user_id uuid not null references auth.users(id) on delete cascade,
  reviewed_at timestamptz not null default now(),
  primary key (snapshot_id, page_id, user_id)
);

create table public.cloud_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  cloud_project_id uuid not null references public.cloud_projects(id) on delete cascade,
  thread_id uuid references public.review_threads(id) on delete cascade,
  kind text not null check (kind in ('new_thread', 'reply', 'mention')),
  message text not null check (char_length(message) between 1 and 500),
  created_at timestamptz not null default now(),
  read_at timestamptz
);

create index review_threads_page_idx
  on public.review_threads(cloud_project_id, page_id, created_at);
create index review_comments_thread_idx
  on public.review_comments(thread_id, created_at);
create index cloud_notifications_user_idx
  on public.cloud_notifications(user_id, read_at, created_at desc);

alter table public.review_threads enable row level security;
alter table public.review_comments enable row level security;
alter table public.page_reviews enable row level security;
alter table public.cloud_notifications enable row level security;
revoke all on public.review_threads from anon, authenticated;
revoke all on public.review_comments from anon, authenticated;
revoke all on public.page_reviews from anon, authenticated;
revoke all on public.cloud_notifications from anon, authenticated;

create function public.get_page_review_state(
  p_target_project_id uuid,
  p_snapshot_id uuid,
  p_page_id text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_page public.snapshot_pages%rowtype;
  current_mdx text;
  threads jsonb;
  notifications jsonb;
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;

  select page.* into current_page
  from public.snapshots snapshot
  join public.snapshot_pages page on page.snapshot_id = snapshot.id
  where snapshot.id = p_snapshot_id
    and snapshot.cloud_project_id = p_target_project_id
    and page.page_id = p_page_id;
  if not found then
    raise exception 'Page revision not found' using errcode = '22023';
  end if;
  select coalesce(current_page.mdx, blob.text_content) into current_mdx
  from public.content_blobs blob where blob.sha256 = current_page.content_sha256;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', thread.id,
    'snapshotId', thread.snapshot_id,
    'pageId', thread.page_id,
    'pageContentSha256', thread.page_content_sha256,
    'anchorType', thread.anchor_type,
    'anchorKey', thread.anchor_key,
    'anchorLabel', thread.anchor_label,
    'anchorMatches', case
      when thread.page_content_sha256 = current_page.content_sha256 then true
      when thread.anchor_type = 'page' then true
      when thread.anchor_type = 'heading' then position(thread.anchor_label in current_mdx) > 0
      else position(thread.anchor_key in current_mdx) > 0
    end,
    'isCurrentRevision', thread.snapshot_id = p_snapshot_id,
    'resolved', thread.resolved_at is not null,
    'createdBy', creator.email,
    'createdAt', thread.created_at,
    'comments', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', comment.id,
        'body', comment.body,
        'authorId', comment.author_id,
        'authorEmail', author.email,
        'createdAt', comment.created_at
      ) order by comment.created_at), '[]'::jsonb)
      from public.review_comments comment
      join auth.users author on author.id = comment.author_id
      where comment.thread_id = thread.id
    )
  ) order by thread.created_at), '[]'::jsonb)
  into threads
  from public.review_threads thread
  join auth.users creator on creator.id = thread.created_by
  where thread.cloud_project_id = p_target_project_id
    and thread.page_id = p_page_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', notification.id,
    'kind', notification.kind,
    'message', notification.message,
    'threadId', notification.thread_id,
    'createdAt', notification.created_at
  ) order by notification.created_at desc), '[]'::jsonb)
  into notifications
  from (
    select item.*
    from public.cloud_notifications item
    where item.user_id = auth.uid()
      and item.cloud_project_id = p_target_project_id
      and item.read_at is null
    order by item.created_at desc
    limit 20
  ) notification;

  return jsonb_build_object(
    'threads', threads,
    'reviewedByMe', exists (
      select 1 from public.page_reviews review
      where review.snapshot_id = p_snapshot_id
        and review.page_id = p_page_id
        and review.user_id = auth.uid()
    ),
    'notifications', notifications
  );
end;
$$;

create function public.create_review_thread(
  p_target_project_id uuid,
  p_snapshot_id uuid,
  p_page_id text,
  p_anchor_type text,
  p_anchor_key text,
  p_anchor_label text,
  p_body text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  page public.snapshot_pages%rowtype;
  thread_id uuid;
  actor_email text := coalesce(auth.jwt()->>'email', 'A collaborator');
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  if p_anchor_type not in ('page', 'heading', 'citation')
    or char_length(btrim(p_anchor_key)) < 1
    or char_length(btrim(p_anchor_label)) < 1
    or char_length(btrim(p_body)) < 1 then
    raise exception 'valid anchor and comment are required' using errcode = '22023';
  end if;
  select candidate.* into page
  from public.snapshots snapshot
  join public.snapshot_pages candidate on candidate.snapshot_id = snapshot.id
  where snapshot.id = p_snapshot_id
    and snapshot.cloud_project_id = p_target_project_id
    and candidate.page_id = p_page_id;
  if not found then raise exception 'Page revision not found' using errcode = '22023'; end if;

  insert into public.review_threads(
    cloud_project_id, snapshot_id, page_id, page_content_sha256,
    anchor_type, anchor_key, anchor_label, created_by
  ) values (
    p_target_project_id, p_snapshot_id, p_page_id, page.content_sha256,
    p_anchor_type, btrim(p_anchor_key), btrim(p_anchor_label), auth.uid()
  ) returning id into thread_id;
  insert into public.review_comments(thread_id, author_id, body)
  values (thread_id, auth.uid(), btrim(p_body));

  insert into public.cloud_notifications(user_id, cloud_project_id, thread_id, kind, message)
  select member.user_id, p_target_project_id, thread_id, 'new_thread',
    actor_email || ' started a review thread on ' || left(btrim(p_anchor_label), 160)
  from public.cloud_project_members member
  where member.cloud_project_id = p_target_project_id
    and member.user_id <> auth.uid();
  return thread_id;
end;
$$;

create function public.reply_review_thread(p_thread_id uuid, p_body text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  thread public.review_threads%rowtype;
  comment_id uuid;
  actor_email text := coalesce(auth.jwt()->>'email', 'A collaborator');
begin
  select candidate.* into thread from public.review_threads candidate where candidate.id = p_thread_id;
  if not found or auth.uid() is null or not public.can_read_cloud_project(thread.cloud_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  if char_length(btrim(p_body)) < 1 then
    raise exception 'reply cannot be empty' using errcode = '22023';
  end if;
  insert into public.review_comments(thread_id, author_id, body)
  values (thread.id, auth.uid(), btrim(p_body)) returning id into comment_id;
  update public.review_threads set updated_at = now() where id = thread.id;

  insert into public.cloud_notifications(user_id, cloud_project_id, thread_id, kind, message)
  select member.user_id, thread.cloud_project_id, thread.id,
    case when position('@' || lower(account.email) in lower(p_body)) > 0 then 'mention' else 'reply' end,
    actor_email || ' replied to ' || left(thread.anchor_label, 160)
  from public.cloud_project_members member
  join auth.users account on account.id = member.user_id
  where member.cloud_project_id = thread.cloud_project_id
    and member.user_id <> auth.uid();
  return comment_id;
end;
$$;

create function public.set_review_thread_resolved(p_thread_id uuid, p_resolved boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare thread public.review_threads%rowtype;
begin
  select candidate.* into thread from public.review_threads candidate where candidate.id = p_thread_id;
  if not found or auth.uid() is null or not public.can_read_cloud_project(thread.cloud_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  if thread.created_by <> auth.uid() and not public.is_cloud_project_owner(thread.cloud_project_id) then
    raise exception 'thread author or project owner required' using errcode = '42501';
  end if;
  update public.review_threads
  set resolved_at = case when p_resolved then now() else null end,
      resolved_by = case when p_resolved then auth.uid() else null end,
      updated_at = now()
  where id = thread.id;
end;
$$;

create function public.mark_page_revision_reviewed(
  p_target_project_id uuid,
  p_snapshot_id uuid,
  p_page_id text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare page public.snapshot_pages%rowtype;
begin
  if auth.uid() is null or not public.can_read_cloud_project(p_target_project_id) then
    raise exception 'project membership required' using errcode = '42501';
  end if;
  select candidate.* into page
  from public.snapshots snapshot
  join public.snapshot_pages candidate on candidate.snapshot_id = snapshot.id
  where snapshot.id = p_snapshot_id
    and snapshot.cloud_project_id = p_target_project_id
    and candidate.page_id = p_page_id;
  if not found then raise exception 'Page revision not found' using errcode = '22023'; end if;
  insert into public.page_reviews(snapshot_id, page_id, page_content_sha256, user_id)
  values (p_snapshot_id, p_page_id, page.content_sha256, auth.uid())
  on conflict (snapshot_id, page_id, user_id) do update set reviewed_at = now();
end;
$$;

revoke all on function public.get_page_review_state(uuid, uuid, text) from public;
revoke all on function public.create_review_thread(uuid, uuid, text, text, text, text, text) from public;
revoke all on function public.reply_review_thread(uuid, text) from public;
revoke all on function public.set_review_thread_resolved(uuid, boolean) from public;
revoke all on function public.mark_page_revision_reviewed(uuid, uuid, text) from public;
grant execute on function public.get_page_review_state(uuid, uuid, text) to authenticated;
grant execute on function public.create_review_thread(uuid, uuid, text, text, text, text, text) to authenticated;
grant execute on function public.reply_review_thread(uuid, text) to authenticated;
grant execute on function public.set_review_thread_resolved(uuid, boolean) to authenticated;
grant execute on function public.mark_page_revision_reviewed(uuid, uuid, text) to authenticated;
