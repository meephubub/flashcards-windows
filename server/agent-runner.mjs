import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { generateText, stepCountIs } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { getLitertModelId, getLitertUrl } from "./litert-runtime.mjs";
import { createTools } from "./tools.mjs";

let db = null;

function ensureDb(dataDir) {
  if (db) return db;
  const memoryDir = join(dataDir, "memory");
  mkdirSync(memoryDir, { recursive: true });
  const dbPath = join(memoryDir, "history.db");
  db = new Database(dbPath);
  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT,
      role TEXT,
      content TEXT,
      created_at INTEGER
    )
  `);
  return db;
}

function loadHistory(dataDir, threadId) {
  const database = ensureDb(dataDir);
  const rows = database.query("SELECT role, content FROM messages WHERE thread_id = ? ORDER BY created_at ASC").all(threadId);
  return rows.map((row) => ({
    role: row.role,
    content: row.content,
  }));
}

function saveMessage(dataDir, threadId, role, content) {
  const database = ensureDb(dataDir);
  const id = crypto.randomUUID();
  database.run(
    "INSERT INTO messages (id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
    [id, threadId, role, content, Date.now()],
  );
}

export function createLocalModel(modelId) {
  const openai = createOpenAI({
    baseURL: `${getLitertUrl()}/v1`,
    apiKey: "local",
  });
  return openai.chat(modelId || getLitertModelId());
}

export async function runStudyAgent({ dataDir, modelId, threadId, context, prompt }) {
  const history = loadHistory(dataDir, threadId);
  
  // Format the workspace metadata block as a system/user instruction prefix
  const parts = [];
  if (context) {
    if (context.decks && context.decks.length > 0) {
      parts.push(`Decks: ${context.decks.length} available (use searchDecks tool to explore)`);
    }
    if (context.cards && context.cards.length > 0) {
      parts.push(`Cards: ${context.cards.length} sampled (use searchCards tool to explore)`);
    }
    if (context.notes && context.notes.length > 0) {
      parts.push(`Notes: ${context.notes.length} available (use searchNotes tool to explore)`);
    }
    if (context.tasks && context.tasks.length > 0) {
      const openTasks = context.tasks.filter((t) => !t.done).length;
      parts.push(`Tasks: ${openTasks}/${context.tasks.length} open (use searchTasks tool to explore)`);
    }
  }
  const contextBlock = parts.length > 0
    ? "## WORKSPACE METADATA\n\n" + parts.join("\n")
    : "No workspace context was provided.";

  const instructions = [
    "You are the AI mode inside a minimal flashcards command palette.",
    "Help the user study, summarize, quiz themselves, plan homework, and turn rough notes into flashcards.",
    "You receive minimal workspace metadata (counts only). Use search tools (searchNotes, searchDecks, searchCards, searchTasks) to explore content when needed.",
    "Use memory for stable preferences, recurring study goals, and details the user asks you to remember.",
    "Prefer short, structured Markdown. Be concrete, accurate, and useful rather than chatty.",
    "For quiz requests, ask one question at a time unless the user asks for a full quiz.",
    "For flashcard creation, use compact Front/Back pairs.",
    "You can control the smart home devices/lights using the controlLights tool if the user asks you to turn their lights on or off.",
  ].join("\n");

  const model = createLocalModel(modelId);
  // Pass the full context (including userId for semanticSearch tool) to createTools.
  const tools = createTools(context);

  const fullPrompt = `${contextBlock}\n\nUser request:\n${prompt}`;

  // Build the messages list
  const messages = [
    ...history,
    { role: "user", content: fullPrompt }
  ];

  console.log(`[agent-runner] Executing text generation with threadId: ${threadId}, history messages count: ${history.length}`);
  const result = await generateText({
    model,
    system: instructions,
    messages,
    tools,
    stopWhen: stepCountIs(10),
    temperature: 0.35,
  });

  // Save the interaction
  saveMessage(dataDir, threadId, "user", prompt);
  saveMessage(dataDir, threadId, "assistant", result.text);

  return result;
}
