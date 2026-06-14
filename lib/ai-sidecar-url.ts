export const AI_SIDECAR_URL =
  import.meta.env.VITE_AI_SIDECAR_URL || "http://127.0.0.1:8788";

export const AI_COMMAND_URL = `${AI_SIDECAR_URL}/ai/command`;
