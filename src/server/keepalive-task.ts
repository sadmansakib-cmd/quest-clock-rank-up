import { defineTask } from "nitro/task";

type EnvMap = Record<string, string | undefined>;

function readEnv(cfEnv: EnvMap | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const fromCf = cfEnv?.[key];
    if (typeof fromCf === "string" && fromCf.length > 0) return fromCf;
    if (typeof process !== "undefined") {
      const fromProc = process.env[key];
      if (typeof fromProc === "string" && fromProc.length > 0) return fromProc;
    }
    const metaEnv = import.meta.env as unknown as EnvMap | undefined;
    const fromMeta = metaEnv?.[key];
    if (typeof fromMeta === "string" && fromMeta.length > 0) return fromMeta;
  }
  return undefined;
}

async function pingEndpoint(url: string, apiKey: string): Promise<number> {
  const res = await fetch(url, {
    method: "GET",
    headers: {
      apikey: apiKey,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  await res.body?.cancel();
  return res.status;
}

interface KeepaliveResult {
  ok: boolean;
  restStatus: number;
  authStatus: number;
  skipped?: boolean;
}

export default defineTask<KeepaliveResult>({
  meta: {
    name: "supabase:keepalive",
    description: "Ping Supabase REST and Auth health endpoints to prevent free-tier auto-pause.",
  },
  async run({ context }) {
    const cf = (context as { cloudflare?: { env?: EnvMap } } | undefined)?.cloudflare;
    const rawUrl = readEnv(cf?.env, "SUPABASE_URL", "VITE_SUPABASE_URL");
    const apiKey = readEnv(cf?.env, "SUPABASE_PUBLISHABLE_KEY", "VITE_SUPABASE_PUBLISHABLE_KEY");

    if (!rawUrl || !apiKey) {
      console.error(
        JSON.stringify({
          message: "supabase keepalive skipped: missing env",
          hasUrl: Boolean(rawUrl),
          hasKey: Boolean(apiKey),
        }),
      );
      return { result: { ok: false, restStatus: 0, authStatus: 0, skipped: true } };
    }

    const baseUrl = rawUrl.replace(/\/+$/, "");
    let restStatus = 0;
    let authStatus = 0;
    let errorMessage: string | undefined;

    try {
      [restStatus, authStatus] = await Promise.all([
        pingEndpoint(`${baseUrl}/rest/v1/`, apiKey),
        pingEndpoint(`${baseUrl}/auth/v1/health`, apiKey),
      ]);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    const ok = restStatus >= 200 && restStatus < 400 && authStatus >= 200 && authStatus < 400;
    const payload = {
      message: ok ? "supabase keepalive ok" : "supabase keepalive failed",
      ok,
      restStatus,
      authStatus,
      ...(errorMessage ? { error: errorMessage } : {}),
    };

    if (ok) console.log(JSON.stringify(payload));
    else console.error(JSON.stringify(payload));

    return { result: { ok, restStatus, authStatus } };
  },
});
