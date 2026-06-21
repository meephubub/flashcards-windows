import { tool } from "ai";
import { z } from "zod";
import { embedText } from "./embed.mjs";
import { searchEmbeddings } from "./vector-search.mjs";

const VOICEMONKEY_LIGHT_OFF_URL =
  "https://api-v2.voicemonkey.io/trigger?token=814e797e65ae46a6828e1001150bd8ac_0a30f8185cdd6014f8a9b1d0ef1b326a&device=fan-off";
const VOICEMONKEY_LIGHT_ON_URL =
  "https://api-v2.voicemonkey.io/trigger?token=814e797e65ae46a6828e1001150bd8ac_0a30f8185cdd6014f8a9b1d0ef1b326a&device=fan-on";

export function createTools(workspaceContext = {}) {
  const notes = Array.isArray(workspaceContext.notes) ? workspaceContext.notes : [];
  const decks = Array.isArray(workspaceContext.decks) ? workspaceContext.decks : [];
  const cards = Array.isArray(workspaceContext.cards) ? workspaceContext.cards : [];
  const tasks = Array.isArray(workspaceContext.tasks) ? workspaceContext.tasks : [];
  const userId = workspaceContext.userId ?? null;

  return {
    controlLights: tool({
      description: "Turn the lights on or off via VoiceMonkey API trigger.",
      inputSchema: z.object({
        action: z
          .enum(["on", "off"])
          .describe("Whether to turn the lights on or off."),
      }),
      execute: async ({ action }) => {
        console.log("[tool] controlLights called with action:", action);
        const url = action === "on" ? VOICEMONKEY_LIGHT_ON_URL : VOICEMONKEY_LIGHT_OFF_URL;
        try {
          const response = await fetch(url, { method: "GET" });
          if (response.ok) {
            return {
              success: true,
              message: `Successfully turned the lights ${action}.`,
            };
          } else {
            return {
              success: false,
              message: `Failed to trigger lights: ${response.statusText}`,
            };
          }
        } catch (error) {
          return {
            success: false,
            message: `Error controlling lights: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      },
    }),

    searchNotes: tool({
      description: "Search through notes in the workspace by keyword, category, or status.",
      inputSchema: z.object({
        query: z.string().describe("Search query to find relevant notes").optional(),
        category: z.string().describe("Filter by note category").optional(),
        status: z.string().describe("Filter by note status").optional(),
        limit: z
          .number()
          .default(10)
          .describe("Maximum number of results to return"),
      }),
      execute: async ({ query, category, status, limit = 10 }) => {
        console.log("[tool] searchNotes called with query:", query);
        let filtered = notes;

        if (query) {
          const q = query.toLowerCase();
          filtered = filtered.filter(
            (n) =>
              n.title?.toLowerCase().includes(q) ||
              n.content?.toLowerCase().includes(q),
          );
        }

        if (category) {
          filtered = filtered.filter((n) => n.category === category);
        }

        if (status) {
          filtered = filtered.filter((n) => n.status === status);
        }

        const results = filtered.slice(0, limit).map((n) => ({
          title: n.title || "Untitled",
          content: n.content || "",
          category: n.category,
          status: n.status,
        }));

        return { results, count: results.length };
      },
    }),

    searchDecks: tool({
      description: "Search through decks in the workspace by name or description.",
      inputSchema: z.object({
        query: z.string().describe("Search query to find relevant decks").optional(),
        limit: z
          .number()
          .default(10)
          .describe("Maximum number of results to return"),
      }),
      execute: async ({ query, limit = 10 }) => {
        console.log("[tool] searchDecks called with query:", query);
        let filtered = decks;

        if (query) {
          const q = query.toLowerCase();
          filtered = filtered.filter(
            (d) =>
              d.name?.toLowerCase().includes(q) ||
              d.description?.toLowerCase().includes(q),
          );
        }

        const results = filtered.slice(0, limit).map((d) => ({
          name: d.name || "Untitled",
          description: d.description,
          cardCount: d.cardCount || 0,
        }));

        return { results, count: results.length };
      },
    }),

    searchCards: tool({
      description: "Search through flashcards in the workspace by front text, back text, or tag.",
      inputSchema: z.object({
        query: z.string().describe("Search query to find relevant cards").optional(),
        tag: z.string().describe("Filter by card tag").optional(),
        limit: z
          .number()
          .default(10)
          .describe("Maximum number of results to return"),
      }),
      execute: async ({ query, tag, limit = 10 }) => {
        console.log("[tool] searchCards called with query:", query);
        let filtered = cards;

        if (query) {
          const q = query.toLowerCase();
          filtered = filtered.filter(
            (c) =>
              c.front?.toLowerCase().includes(q) ||
              c.back?.toLowerCase().includes(q),
          );
        }

        if (tag) {
          filtered = filtered.filter((c) => c.tag === tag);
        }

        const results = filtered.slice(0, limit).map((c) => ({
          front: c.front || "",
          back: c.back || "",
          tag: c.tag,
        }));

        return { results, count: results.length };
      },
    }),

    searchTasks: tool({
      description: "Search through tasks/homework in the workspace by subject, priority, or completion status.",
      inputSchema: z.object({
        subject: z.string().describe("Filter by subject").optional(),
        priority: z.string().describe("Filter by priority").optional(),
        done: z.boolean().describe("Filter by completion status").optional(),
        limit: z
          .number()
          .default(10)
          .describe("Maximum number of results to return"),
      }),
      execute: async ({ subject, priority, done, limit = 10 }) => {
        console.log("[tool] searchTasks called with subject:", subject);
        let filtered = tasks;

        if (subject) {
          filtered = filtered.filter((t) => t.subject === subject);
        }

        if (priority) {
          filtered = filtered.filter((t) => t.priority === priority);
        }

        if (done !== undefined) {
          filtered = filtered.filter((t) => t.done === done);
        }

        const results = filtered.slice(0, limit).map((t) => ({
          subject: t.subject || "Untitled",
          due_date: t.due_date,
          priority: t.priority,
          done: t.done || false,
        }));

        return { results, count: results.length };
      },
    }),

    summarizeWorkspace: tool({
      description: "Summarize counts and notable study areas from the workspace context provided with the current request.",
      inputSchema: z.object({
        focus: z
          .enum(["decks", "cards", "notes", "tasks", "all"])
          .default("all")
          .describe("The workspace area to summarize."),
      }),
      execute: async ({ focus = "all" }) => {
        console.log("[tool] summarizeWorkspace called with focus:", focus);
        const lines = [];
        const include = (area) => focus === "all" || focus === area;

        if (include("decks")) lines.push(`${decks.length} decks`);
        if (include("cards")) lines.push(`${cards.length} cards in the sampled context`);
        if (include("notes")) lines.push(`${notes.length} recent notes`);
        if (include("tasks")) {
          const openTasks = tasks.filter((task) => !task.done).length;
          lines.push(`${openTasks}/${tasks.length} tasks open`);
        }

        const summary = lines.length ? lines.join(", ") : "No workspace context was provided.";
        return { summary };
      },
    }),

    semanticSearch: tool({
      description:
        "Perform a semantic / meaning-based search across the user's notes and flashcards using vector similarity. " +
        "Use this when the user asks to find content by concept, meaning, or topic rather than an exact keyword. " +
        "Returns the most relevant notes and cards ranked by semantic similarity.",
      inputSchema: z.object({
        query: z
          .string()
          .describe("Natural-language description of what to find."),
        limit: z
          .number()
          .default(8)
          .describe("Maximum number of results to return (1-20)."),
        threshold: z
          .number()
          .default(0.45)
          .describe("Minimum cosine similarity threshold (0-1). Lower = more results."),
      }),
      execute: async ({ query, limit = 8, threshold = 0.45 }) => {
        console.log("[tool] semanticSearch called with query:", query);

        if (!userId) {
          return {
            results: [],
            error: "No user ID available — cannot perform vector search.",
          };
        }

        try {
          const queryEmbedding = await embedText(String(query));
          const results = await searchEmbeddings({
            userId,
            queryEmbedding,
            limit: Math.min(Math.max(1, Number(limit)), 20),
            threshold: Number(threshold),
          });

          const formatted = results.map((r) => ({
            type: r.source_type,
            id: r.source_id,
            content: r.content.slice(0, 400),
            similarity: Math.round(r.similarity * 100) / 100,
          }));

          return { results: formatted, count: formatted.length };
        } catch (err) {
          console.error("[tool] semanticSearch error:", err);
          return {
            results: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),
  };
}
