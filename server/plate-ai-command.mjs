import { createGroq } from "@ai-sdk/groq";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  streamText,
} from "ai";

const EDITOR_MODEL =
  process.env.GROQ_EDITOR_MODEL || "openai/gpt-oss-120b";

function groqApiKey() {
  return (
    process.env.GROQ_API_KEY ||
    process.env.GROQ_KEY ||
    process.env.VITE_GROQ_KEY
  );
}

function getLastUserText(messages) {
  const last = messages?.at(-1);
  if (!last?.parts) return "";

  return last.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function nodeText(node) {
  if (!node || typeof node !== "object") return "";

  if (typeof node.text === "string") {
    return node.text;
  }

  if (Array.isArray(node.children)) {
    return node.children.map(nodeText).join("");
  }

  return "";
}

function serializeDocument(children) {
  if (!Array.isArray(children)) return "";

  return children
    .map((block) => nodeText(block).trim())
    .filter(Boolean)
    .join("\n\n");
}

function buildPrompt({ toolName, messages, ctx }) {
  const instruction = getLastUserText(messages);
  const document = serializeDocument(ctx?.children);
  const hasSelection = Boolean(ctx?.selection);

  if (toolName === "edit") {
    return {
      system: [
        "You are a writing assistant embedded in a markdown note editor.",
        "Rewrite content according to the user instruction.",
        "Return only the edited markdown/text with no preamble or explanation.",
        "Preserve structure, headings, and list formatting unless asked to change them.",
      ].join(" "),
      prompt: [
        instruction ? `Instruction:\n${instruction}` : "",
        document ? `Document:\n${document}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  if (hasSelection && document) {
    return {
      system: [
        "You are a writing assistant embedded in a markdown note editor.",
        "Use the document context to fulfill the user instruction.",
        "Return only the final markdown content with no preamble.",
      ].join(" "),
      prompt: [
        instruction ? `Instruction:\n${instruction}` : "",
        `Context:\n${document}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  return {
    system: [
      "You are a writing assistant embedded in a markdown note editor.",
      "Generate helpful note content in markdown.",
      "Return only the content with no preamble.",
    ].join(" "),
    prompt: instruction || "Continue writing.",
  };
}

export async function handlePlateAiCommand(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const ctx = body?.ctx && typeof body.ctx === "object" ? body.ctx : {};
  const toolName = ctx.toolName || "generate";

  const groq = createGroq({ apiKey: groqApiKey() });
  const { system, prompt } = buildPrompt({ toolName, messages, ctx });

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      writer.write({
        type: "data-toolName",
        data: toolName,
      });

      const modelMessages = await convertToModelMessages(messages);
      const result = streamText({
        model: groq(EDITOR_MODEL),
        system,
        temperature: 0.35,
        messages:
          modelMessages.length > 0
            ? modelMessages
            : [{ role: "user", content: prompt }],
      });

      writer.merge(result.toUIMessageStream({ sendFinish: false }));
    },
  });

  return createUIMessageStreamResponse({ stream });
}

export async function pipeWebResponse(webResponse, nodeResponse) {
  webResponse.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "transfer-encoding") return;
    nodeResponse.setHeader(key, value);
  });

  nodeResponse.writeHead(webResponse.status);

  if (!webResponse.body) {
    nodeResponse.end();
    return;
  }

  const reader = webResponse.body.getReader();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    nodeResponse.write(Buffer.from(value));
  }

  nodeResponse.end();
}
