/**
 * vector-search.mjs
 * Thin Supabase wrapper for embedding upserts and similarity search.
 *
 * Uses the SERVICE_ROLE key so it can write rows on behalf of any user
 * without the JWT auth layer getting in the way.
 * This module is only imported inside the sidecar process — the key
 * never reaches the browser.
 */

import { createClient } from "@supabase/supabase-js";

/** @returns {import("@supabase/supabase-js").SupabaseClient} */
function getAdminClient() {
  const url =
    process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error(
      "VITE_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set for vector search.",
    );
  }

  // createClient is cheap — options object disables session persistence
  // so there's no token storage side effect.
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Upsert a single embedding row.
 * Conflicts on (user_id, source_type, source_id) → update in place.
 *
 * @param {{ userId: string, sourceType: 'note'|'card', sourceId: string, content: string, embedding: number[] }} opts
 */
export async function upsertEmbedding({
  userId,
  sourceType,
  sourceId,
  content,
  embedding,
}) {
  const supabase = getAdminClient();

  const { error } = await supabase.from("embeddings").upsert(
    {
      user_id: userId,
      source_type: sourceType,
      source_id: String(sourceId),
      content,
      embedding,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,source_type,source_id" },
  );

  if (error) {
    throw new Error(`Embedding upsert failed: ${error.message}`);
  }
}

/**
 * Cosine-similarity search via the match_embeddings RPC.
 *
 * @param {{ userId: string, queryEmbedding: number[], limit?: number, threshold?: number }} opts
 * @returns {Promise<Array<{ id: string, source_type: string, source_id: string, content: string, similarity: number }>>}
 */
export async function searchEmbeddings({
  userId,
  queryEmbedding,
  limit = 10,
  threshold = 0.45,
}) {
  const supabase = getAdminClient();

  const { data, error } = await supabase.rpc("match_embeddings", {
    p_user_id: userId,
    p_query_embedding: queryEmbedding,
    p_match_threshold: threshold,
    p_match_count: limit,
  });

  if (error) {
    throw new Error(`Embedding search failed: ${error.message}`);
  }

  return data ?? [];
}

/**
 * Delete all embeddings for a given (userId, sourceType, sourceId).
 * Used when a note or card is deleted.
 *
 * @param {{ userId: string, sourceType: string, sourceId: string }} opts
 */
export async function deleteEmbedding({ userId, sourceType, sourceId }) {
  const supabase = getAdminClient();

  const { error } = await supabase
    .from("embeddings")
    .delete()
    .eq("user_id", userId)
    .eq("source_type", sourceType)
    .eq("source_id", String(sourceId));

  if (error) {
    throw new Error(`Embedding delete failed: ${error.message}`);
  }
}
