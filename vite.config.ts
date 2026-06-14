import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Tauri runs `beforeDevCommand` with cwd = src-tauri; anchor paths here so .env loads from repo root.
const projectRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, projectRoot, "");
  console.log("[Vite Config] Loaded environment keys:", Object.keys(env).filter(k => k.startsWith("VITE_")));
  
  return {
    root: projectRoot,
    envDir: projectRoot,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": projectRoot,
      },
    },
    clearScreen: false,
    optimizeDeps: {
      include: ["platejs/react", "@platejs/markdown", "@platejs/basic-nodes/react"],
    },
    server: {
      port: 1420,
      strictPort: true,
    },
    build: {
      rollupOptions: {
        input: {
          main: "./index.html",
          "sticky-note": "./sticky-note.html",
          "moodboard-tile": "./moodboard-tile.html",
        },
      },
    },
  };
});
