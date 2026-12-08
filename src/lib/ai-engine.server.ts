import { getRequest } from "@tanstack/react-start/server";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { parseCommandLocally } from "./ai-local-parser";
import type { AiAction, AiAssistantResponse, AiProvider, AiTaskSummary } from "./ai-types";
import type { Intensity } from "./game";

const TaskSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string().max(150),
  intensity: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
  scheduledAt: z.string().nullable(),
  done: z.boolean(),
  timerMinutes: z.number().nullable(),
});

export const AiInputSchema = z.object({
  message: z.string().trim().min(1).max(1000),
  tasks: z.array(TaskSummarySchema).max(100),
  nowIso: z.string(),
  timezoneOffsetMinutes: z.number().int().min(-840).max(840),
  timeZone: z.string().max(80),
});

const LlmActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("create_task"),
    title: z.string().trim().min(1).max(120),
    scheduledAt: z.string().nullable().optional(),
    intensity: z.number().min(1).max(5).optional(),
    timerMinutes: z.number().int().min(1).max(600).nullable().optional(),
  }),
  z.object({
    type: z.literal("complete_task"),
    taskId: z.string().min(1),
  }),
  z.object({
    type: z.literal("uncomplete_task"),
    taskId: z.string().min(1),
  }),
  z.object({
    type: z.literal("start_timer"),
    taskId: z.string().min(1),
    timerMinutes: z.number().int().min(1).max(600),
  }),
  z.object({
    type: z.literal("delete_task"),
    taskId: z.string().min(1),
  }),
]);

const LlmResponseSchema = z.object({
  reply: z.string().min(1).max(400),
  autoApply: z.boolean().optional(),
  actions: z.array(LlmActionSchema).max(5),
});

type EnvBag = Record<string, unknown>;

function getCfEnv(): EnvBag | undefined {
  return (
    (globalThis as { __cf_env__?: EnvBag; __env__?: EnvBag }).__cf_env__ ??
    (globalThis as { __env__?: EnvBag }).__env__
  );
}

function readServerEnv(...keys: string[]): string | undefined {
  const cfEnv = getCfEnv();
  for (const key of keys) {
    const fromCf = cfEnv?.[key];
    if (typeof fromCf === "string" && fromCf.length > 0) return fromCf;
    if (typeof process !== "undefined") {
      const fromProc = process.env[key];
      if (typeof fromProc === "string" && fromProc.length > 0) return fromProc;
    }
    const metaEnv = import.meta.env as unknown as Record<string, string | undefined> | undefined;
    const fromMeta = metaEnv?.[key];
    if (typeof fromMeta === "string" && fromMeta.length > 0) return fromMeta;
  }
  return undefined;
}

export async function verifyUserRequest(): Promise<string> {
  const request = getRequest();
  const authHeader = request?.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    throw new Error("Unauthorized: missing session token");
  }
  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) {
    throw new Error("Unauthorized: empty session token");
  }

  const supabaseUrl = readServerEnv("SUPABASE_URL", "VITE_SUPABASE_URL");
  const supabaseKey = readServerEnv("SUPABASE_PUBLISHABLE_KEY", "VITE_SUPABASE_PUBLISHABLE_KEY");
  if (!supabaseUrl || !supabaseKey) {
    throw new Error("Server auth configuration missing");
  }

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  if (typeof supabase.auth.getClaims === "function") {
    const { data, error } = await supabase.auth.getClaims(token);
    if (!error && data?.claims?.sub) return String(data.claims.sub);
  }
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user?.id) {
    throw new Error("Unauthorized: invalid session");
  }
  return data.user.id;
}

function formatUtcOffset(offsetMinutesEast: number): string {
  const sign = offsetMinutesEast >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutesEast);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function parseScheduledAt(
  raw: string | null | undefined,
  timezoneOffsetMinutes: number,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Explicit offset (Z or +HH:MM / -HH:MM): parse directly
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }

  // Naive local timestamp from an LLM (e.g. "2026-12-09T12:00"): apply user's offset so UTC server matches local time
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (m) {
    const utcFromNaive = Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6] ?? "0"),
    );
    return new Date(utcFromNaive + timezoneOffsetMinutes * 60_000).toISOString();
  }

  const fallbackMs = Date.parse(trimmed);
  return Number.isNaN(fallbackMs) ? null : new Date(fallbackMs).toISOString();
}

function buildSystemPrompt(input: z.infer<typeof AiInputSchema>): string {
  const localNow = new Date(
    (Date.parse(input.nowIso) || Date.now()) - input.timezoneOffsetMinutes * 60_000,
  )
    .toISOString()
    .replace("Z", "");
  const utcOffset = formatUtcOffset(-input.timezoneOffsetMinutes);

  const compactTasks = input.tasks.slice(0, 60).map((t) => ({
    id: t.id,
    title: t.title,
    intensity: t.intensity,
    done: t.done,
    scheduledAt: t.scheduledAt,
  }));

  return [
    "You are Miss Minutes, the warm, clever, and snappy AI clock assistant inside Timely. The user calls you 'Miss Minutes' or 'মিস মিনিটস'.",
    "You understand English, Bengali (বাংলা), and Banglish seamlessly in both voice transcripts and text.",
    `Current user local date-time: ${localNow} (timeZone: ${input.timeZone}, UTC offset: ${utcOffset}).`,
    `Current UTC ISO: ${input.nowIso}.`,
    `User's current tasks JSON: ${JSON.stringify(compactTasks)}`,
    "",
    "Return ONLY valid JSON matching:",
    '{ "reply": string, "autoApply": boolean, "actions": Array<Action> }',
    "Where Action is one of:",
    '- { "type": "create_task", "title": string (concise, max 120 chars; never include wake words like Miss Minutes), "scheduledAt": ISO-8601 string or null, "intensity": 1|2|3|4|5, "timerMinutes": number|null }',
    '- { "type": "complete_task", "taskId": exact id from tasks }',
    '- { "type": "uncomplete_task", "taskId": exact id from tasks }',
    '- { "type": "start_timer", "taskId": exact id from tasks, "timerMinutes": number (1-600) }',
    '- { "type": "delete_task", "taskId": exact id from tasks }',
    "",
    "Rules:",
    "1. Intensity levels: 1=Easy (10 XP), 2=Normal (20 XP), 3=Hard (35 XP), 4=Intense (55 XP), 5=Epic (80 XP). If user omits intensity, infer smartly from task context (e.g. exam/interview=4, meeting/workout=3, call/errand=1, default=2).",
    `2. Convert user-mentioned local dates/times (like 'আজ 12:00', 'কাল বিকাল ৫টা', 'tomorrow 3pm', 'Dec 12 5pm') using UTC${utcOffset} into ISO-8601 with explicit offset (e.g. 2026-12-09T12:00:00${utcOffset}) or Z.`,
    "3. For completion requests (e.g. 'ক্যারিয়ার কোয়েস্ট হয়ে গেছে', 'Pass save info is done', 'Check off Career Quest'), match phonetically/semantically to the exact existing taskId from the tasks list.",
    "4. Set autoApply=true if user explicitly commits (e.g. 'assign', 'অ্যাসাইন', 'add', 'schedule it', 'করে দাও', 'হয়ে গেছে', 'done', 'mark done', 'complete', 'check off', 'start timer'). Set autoApply=false for drafts without explicit assign/commit or delete confirmations.",
    "5. Reply concisely as Miss Minutes in the same language the user used (English for English commands, Bengali for Bengali/Banglish commands). If the user only greets you (e.g. 'Hey Miss Minutes'), return actions: [] with a friendly greeting.",
  ].join("\n");
}

function extractJsonObject(rawText: string): unknown {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Invalid JSON from AI model");
  }
}

function clampIntensity(n: number | undefined): Intensity {
  const rounded = Math.round(n ?? 2);
  if (rounded <= 1) return 1;
  if (rounded >= 5) return 5;
  return rounded as Intensity;
}

export function sanitizeLlmResponse(
  rawObj: unknown,
  tasks: AiTaskSummary[],
  provider: AiProvider,
  timezoneOffsetMinutes = 0,
): AiAssistantResponse {
  const parsed = LlmResponseSchema.parse(rawObj);
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const actions: AiAction[] = [];

  for (const a of parsed.actions) {
    if (a.type === "create_task") {
      actions.push({
        type: "create_task",
        title: a.title.trim().slice(0, 120),
        scheduledAt: parseScheduledAt(a.scheduledAt, timezoneOffsetMinutes),
        intensity: clampIntensity(a.intensity),
        timerMinutes: a.timerMinutes ?? null,
      });
    } else {
      const existing = taskMap.get(a.taskId);
      if (!existing) continue;
      if (a.type === "complete_task" || a.type === "uncomplete_task" || a.type === "delete_task") {
        actions.push({ type: a.type, taskId: existing.id, title: existing.title });
      } else if (a.type === "start_timer") {
        actions.push({
          type: "start_timer",
          taskId: existing.id,
          title: existing.title,
          timerMinutes: a.timerMinutes,
        });
      }
    }
  }

  return {
    reply: parsed.reply,
    autoApply: parsed.autoApply ?? false,
    actions,
    provider,
  };
}

interface GeminiModelSpec {
  model: string;
  thinkingConfig?: Record<string, unknown>;
}

// Distinct free-tier quota buckets across 3.5+ and 4 generations (3.5-flash & 3.6-flash share one bucket).
const DEFAULT_GEMINI_MODELS: GeminiModelSpec[] = [
  { model: "gemini-3.6-flash" },
  { model: "gemini-3-flash-preview" },
  { model: "gemini-3.5-flash-lite" },
  { model: "gemini-4-hydrogen" },
];

export async function callGemini(
  apiKey: string,
  systemPrompt: string,
  userMessage: string,
  preferredModel?: string,
): Promise<unknown> {
  const candidates = preferredModel
    ? [
        { model: preferredModel },
        ...DEFAULT_GEMINI_MODELS.filter((m) => m.model !== preferredModel),
      ]
    : DEFAULT_GEMINI_MODELS;

  let lastError: unknown;
  for (const spec of candidates) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${spec.model}:generateContent`;
      const generationConfig: Record<string, unknown> = {
        temperature: 0.1,
        maxOutputTokens: 1024,
        responseMimeType: "application/json",
      };
      if (spec.thinkingConfig) {
        generationConfig["thinkingConfig"] = spec.thinkingConfig;
      }

      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userMessage }] }],
          generationConfig,
        }),
        signal: AbortSignal.timeout(7_500),
      });
      if (!res.ok) {
        throw new Error(`Gemini (${spec.model}) HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        }>;
      };
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      // Skip model internal thought parts so JSON extraction reads only the final answer text.
      const text = parts
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text ?? "")
        .join("");
      if (!text) throw new Error(`Empty Gemini (${spec.model}) response`);
      return extractJsonObject(text);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("All Gemini models failed");
}

async function callOpenAi(
  apiKey: string,
  systemPrompt: string,
  userMessage: string,
): Promise<unknown> {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      temperature: 0.1,
      max_tokens: 512,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error("Empty OpenAI response");
  return extractJsonObject(text);
}

interface WorkersAiBinding {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
}

async function callWorkersAi(
  ai: WorkersAiBinding,
  systemPrompt: string,
  userMessage: string,
): Promise<unknown> {
  const models = ["@cf/google/gemma-4-26b-a4b-it", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"];
  let lastError: unknown;
  for (const model of models) {
    try {
      const result = (await ai.run(model, {
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
        response_format: { type: "json_object" },
        temperature: 0.1,
        max_tokens: 512,
      })) as { response?: unknown; choices?: Array<{ message?: { content?: string } }> };

      const content =
        typeof result?.response === "string"
          ? result.response
          : result?.choices?.[0]?.message?.content;
      if (typeof content === "string") return extractJsonObject(content);
      if (result?.response && typeof result.response === "object") return result.response;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("Workers AI unavailable");
}

export async function executeAiCommand(
  data: z.infer<typeof AiInputSchema>,
): Promise<AiAssistantResponse> {
  const systemPrompt = buildSystemPrompt(data);
  const geminiKey = readServerEnv("GEMINI_API_KEY");
  const preferredGeminiModel = readServerEnv("GEMINI_MODEL");
  const openAiKey = readServerEnv("OPENAI_API_KEY");
  const cfEnv = getCfEnv();
  const workersAi = cfEnv?.["AI"] as WorkersAiBinding | undefined;

  if (geminiKey) {
    try {
      const raw = await callGemini(geminiKey, systemPrompt, data.message, preferredGeminiModel);
      return sanitizeLlmResponse(raw, data.tasks, "gemini", data.timezoneOffsetMinutes);
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "gemini ai fallback",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  if (openAiKey) {
    try {
      const raw = await callOpenAi(openAiKey, systemPrompt, data.message);
      return sanitizeLlmResponse(raw, data.tasks, "openai", data.timezoneOffsetMinutes);
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "openai ai fallback",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  if (workersAi && typeof workersAi.run === "function") {
    try {
      const raw = await callWorkersAi(workersAi, systemPrompt, data.message);
      return sanitizeLlmResponse(raw, data.tasks, "workers-ai", data.timezoneOffsetMinutes);
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "workers-ai fallback",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  return parseCommandLocally(data);
}
