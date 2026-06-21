-- Enable pgvector extension
create extension if not exists vector;

-- Embeddings table: stores one row per (user, source_type, source_id)
create table if not exists public.embeddings (
  id           uuid        primary key default gen_random_uuid(),
  user_id      uuid        not null references auth.users (id) on delete cascade,
  source_type  text        not null,   -- 'note' | 'card'
  source_id    text        not null,   -- original row id (stringified)
  content      text        not null,   -- the text that was embedded
  embedding    vector(768) not null,
  updated_at   timestamptz not null default now()
);

-- Unique index so we can upsert on conflict
create unique index if not exists embeddings_user_source_uidx
  on public.embeddings (user_id, source_type, source_id);

-- HNSW index for fast cosine similarity search
create index if not exists embeddings_hnsw_idx
  on public.embeddings
  using hnsw (embedding vector_cosine_ops)
  with (m = 16, ef_construction = 64);

-- Index on user_id for per-user filtering
create index if not exists embeddings_user_id_idx
  on public.embeddings (user_id);

-- Row-level security
alter table public.embeddings enable row level security;

create policy "Users can read own embeddings"
  on public.embeddings for select
  using (auth.uid() = user_id);

create policy "Users can insert own embeddings"
  on public.embeddings for insert
  with check (auth.uid() = user_id);

create policy "Users can update own embeddings"
  on public.embeddings for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete own embeddings"
  on public.embeddings for delete
  using (auth.uid() = user_id);

-- ------------------------------------------------------------
-- RPC: match_embeddings
-- Performs cosine similarity search for a given user.
-- The service-role key used by the sidecar bypasses RLS, so
-- this function is also callable without a JWT.
-- ------------------------------------------------------------
create or replace function public.match_embeddings(
  p_user_id        uuid,
  p_query_embedding vector(768),
  p_match_threshold float default 0.45,
  p_match_count     int   default 10
)
returns table (
  id          uuid,
  source_type text,
  source_id   text,
  content     text,
  similarity  float
)
language sql
stable
security definer
set search_path = public
as $$
  select
    e.id,
    e.source_type,
    e.source_id,
    e.content,
    1 - (e.embedding <=> p_query_embedding) as similarity
  from public.embeddings e
  where
    e.user_id = p_user_id
    and (1 - (e.embedding <=> p_query_embedding)) > p_match_threshold
  order by e.embedding <=> p_query_embedding
  limit p_match_count;
$$;
