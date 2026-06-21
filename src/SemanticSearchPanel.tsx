import { Database, FileText, RefreshCw, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

// ─── Types ──────────────────────────────────────────────────────────────────

type SemanticResult = {
  id: string;
  source_type: "note" | "card";
  source_id: string;
  content: string;
  similarity: number;
};

type IndexProgress = {
  done: number;
  total: number;
  finished?: boolean;
  error?: string;
};

type NoteShape = {
  id: string;
  title: string;
  content: string;
};

type CardShape = {
  id: string;
  front: string;
  back: string;
};

type DeckShape = {
  id: string;
  name: string;
};

type Props = {
  query: string; // already stripped of the "search:" prefix
  userId: string;
  sidecarUrl: string;
  notes: NoteShape[];
  cards: CardShape[];
  decks: DeckShape[];
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function truncate(text: string, max = 120): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max) + "…";
}

function SimilarityBar({ value }: { value: number }) {
  const pct = Math.round(value * 100);
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        flexShrink: 0,
      }}
    >
      <span
        style={{
          fontSize: 11,
          fontWeight: 700,
          color: "rgba(23,23,23,0.48)",
          width: 30,
          textAlign: "right",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {pct}%
      </span>
      <div
        style={{
          width: 42,
          height: 3,
          borderRadius: 999,
          background: "rgba(23,23,23,0.08)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${pct}%`,
            height: "100%",
            borderRadius: 999,
            background: "rgba(23,23,23,0.52)",
          }}
        />
      </div>
    </div>
  );
}

function SourceBadge({ type }: { type: "note" | "card" }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 3,
        height: 18,
        padding: "0 6px",
        borderRadius: 4,
        background: "rgba(23,23,23,0.07)",
        color: "rgba(23,23,23,0.52)",
        fontSize: 10,
        fontWeight: 700,
        textTransform: "uppercase",
        letterSpacing: "0.06em",
        flexShrink: 0,
      }}
    >
      {type === "note" ? (
        <FileText size={10} style={{ opacity: 0.7 }} />
      ) : (
        <Database size={10} style={{ opacity: 0.7 }} />
      )}
      {type}
    </span>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

export function SemanticSearchPanel({
  query,
  userId,
  sidecarUrl,
  notes,
  cards,
  decks: _decks,
}: Props) {
  const [results, setResults] = useState<SemanticResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [indexProgress, setIndexProgress] = useState<IndexProgress | null>(null);
  const [indexRunning, setIndexRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const indexAbortRef = useRef<AbortController | null>(null);

  // ── Search ────────────────────────────────────────────────────────────────

  const runSearch = useCallback(
    async (q: string) => {
      if (!q.trim()) {
        setResults([]);
        return;
      }

      if (abortRef.current) {
        abortRef.current.abort();
      }
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setLoading(true);
      setError(null);

      try {
        const resp = await fetch(`${sidecarUrl}/ai/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId, query: q, limit: 12, threshold: 0.38 }),
          signal: ctrl.signal,
        });

        if (!resp.ok) {
          const text = await resp.text();
          throw new Error(text || resp.statusText);
        }

        const json = await resp.json();
        setResults(json.results ?? []);
      } catch (err: unknown) {
        if ((err as Error)?.name === "AbortError") return;
        setError((err as Error)?.message ?? String(err));
        setResults([]);
      } finally {
        setLoading(false);
      }
    },
    [sidecarUrl, userId],
  );

  // Re-run whenever the query changes (debounced 320 ms)
  useEffect(() => {
    const id = setTimeout(() => {
      void runSearch(query);
    }, 320);
    return () => clearTimeout(id);
  }, [query, runSearch]);

  // ── Index All ─────────────────────────────────────────────────────────────

  const handleIndexAll = useCallback(async () => {
    if (indexRunning) {
      indexAbortRef.current?.abort();
      setIndexRunning(false);
      setIndexProgress(null);
      return;
    }

    const ctrl = new AbortController();
    indexAbortRef.current = ctrl;
    setIndexRunning(true);
    setIndexProgress({ done: 0, total: 0 });

    // Build all items
    const items = [
      ...notes.map((n) => ({
        sourceType: "note" as const,
        sourceId: n.id,
        content: [n.title, n.content].filter(Boolean).join("\n"),
      })),
      ...cards.map((c) => ({
        sourceType: "card" as const,
        sourceId: c.id,
        content: [c.front, c.back].filter(Boolean).join("\n"),
      })),
    ];

    if (items.length === 0) {
      setIndexRunning(false);
      setIndexProgress(null);
      return;
    }

    try {
      const resp = await fetch(`${sidecarUrl}/ai/index/all`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, items }),
        signal: ctrl.signal,
      });

      if (!resp.ok) {
        const text = await resp.text();
        throw new Error(text || resp.statusText);
      }

      const reader = resp.body?.getReader();
      if (!reader) throw new Error("No response stream");

      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // parse complete NDJSON lines
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const prog = JSON.parse(line) as IndexProgress;
            setIndexProgress(prog);
          } catch {
            // ignore malformed lines
          }
        }
      }
    } catch (err: unknown) {
      if ((err as Error)?.name === "AbortError") return;
      setError((err as Error)?.message ?? String(err));
    } finally {
      setIndexRunning(false);
    }
  }, [indexRunning, notes, cards, sidecarUrl, userId]);

  // ── Render ────────────────────────────────────────────────────────────────
  // Renders as flat children inside the parent section.result-list —
  // no nested scrollable container so we don't double-scroll.

  const hasResults = results.length > 0;
  const isEmpty = !loading && !hasResults && !error;

  return (
    <>
      {/* Section header + Index All */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "13px 20px 6px",
          flexShrink: 0,
        }}
      >
        <p className="section-title" style={{ padding: 0, margin: 0 }}>
          {loading
            ? "Searching…"
            : hasResults
              ? `${results.length} result${results.length !== 1 ? "s" : ""}`
              : "Semantic search"}
        </p>

        <button
          className="token-button"
          onClick={handleIndexAll}
          style={{ gap: 5, opacity: loading ? 0.5 : 1 }}
          disabled={loading}
          title={indexRunning ? "Stop indexing" : "Embed all notes and cards"}
        >
          {indexRunning ? (
            <>
              <X size={11} />
              <span>
                {indexProgress
                  ? `${indexProgress.done}/${indexProgress.total}`
                  : "Indexing…"}
              </span>
            </>
          ) : (
            <>
              <Database size={11} />
              <span>Index All</span>
            </>
          )}
        </button>
      </div>

      {/* Index progress bar */}
      {indexProgress && indexProgress.total > 0 && (
        <div
          style={{
            margin: "0 20px 8px",
            height: 2,
            borderRadius: 999,
            background: "rgba(23,23,23,0.07)",
            overflow: "hidden",
            flexShrink: 0,
          }}
        >
          <div
            style={{
              height: "100%",
              borderRadius: 999,
              background: "rgba(23,23,23,0.36)",
              width: `${Math.round((indexProgress.done / indexProgress.total) * 100)}%`,
              transition: "width 200ms ease",
            }}
          />
        </div>
      )}

      {/* State messages */}
      {loading && (
        <div className="ai-loading">
          <RefreshCw size={20} className="spin" />
          <span>Generating embedding…</span>
        </div>
      )}

      {error && !loading && (
        <p
          style={{
            padding: "12px 20px",
            fontSize: 13,
            color: "rgba(23,23,23,0.48)",
          }}
        >
          {error}
        </p>
      )}

      {isEmpty && !indexRunning && (
        <p className="empty-state">
          {query.trim()
            ? "No results. Try indexing your content first with Index All."
            : "Type to search across notes and cards by meaning."}
        </p>
      )}

      {/* Result rows */}
      {hasResults && !loading && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {results.map((result, i) => (
            <li key={result.id ?? i}>
              <button
                style={{
                  width: "100%",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-start",
                  gap: 5,
                  padding: "10px 20px",
                  border: 0,
                  background: "transparent",
                  textAlign: "left",
                  cursor: "default",
                  borderBottom: "1px solid rgba(23,23,23,0.045)",
                  transition: "background 120ms ease",
                }}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLButtonElement).style.background =
                    "rgba(23,23,23,0.03)";
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLButtonElement).style.background =
                    "transparent";
                }}
              >
                {/* Top row: badge + similarity */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    width: "100%",
                  }}
                >
                  <SourceBadge type={result.source_type as "note" | "card"} />
                  <SimilarityBar value={result.similarity} />
                </div>

                {/* Content snippet */}
                <p
                  style={{
                    fontSize: 13,
                    color: "rgba(23,23,23,0.76)",
                    lineHeight: 1.5,
                    margin: 0,
                    userSelect: "text",
                    WebkitUserSelect: "text",
                  }}
                >
                  {truncate(result.content, 150)}
                </p>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
