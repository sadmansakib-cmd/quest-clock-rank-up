// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type LovableViteTanstackOptions } from "@lovable.dev/vite-tanstack-config";

// Load Wrangler's gitignored .dev.vars into server process.env during local `vite dev` (never during builds).
if (!process.argv.includes("build") && existsSync(".dev.vars")) {
  for (const line of readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2");
    if (!process.env[key]) process.env[key] = val;
  }
}

process.env["NITRO_PRESET"] = process.env["NITRO_PRESET"] || "cloudflare-module";

const nitroConfig = {
  compatibilityDate: "2026-12-08",
  experimental: { tasks: true },
  tasks: {
    "supabase:keepalive": {
      handler: fileURLToPath(new URL("./src/server/keepalive-task.ts", import.meta.url)),
    },
  },
  scheduledTasks: {
    "0 */12 * * *": ["supabase:keepalive"],
  },
  cloudflare: {
    nodeCompat: true,
    deployConfig: true,
    wrangler: {
      name: "quest-clock-rank-up",
      compatibility_date: "2026-12-08",
      ai: { binding: "AI" },
      observability: {
        enabled: true,
        logs: { enabled: true, head_sampling_rate: 1 },
        traces: { enabled: true, head_sampling_rate: 0.01 },
      },
    },
  },
} as Exclude<LovableViteTanstackOptions["nitro"], undefined>;

export default defineConfig({
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
  nitro: nitroConfig,
});
