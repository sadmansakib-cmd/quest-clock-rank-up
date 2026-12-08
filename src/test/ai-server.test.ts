import { afterEach, describe, expect, it, vi } from "vitest";
import { callGemini, executeAiCommand, sanitizeLlmResponse } from "@/lib/ai-engine.server";
import type { AiTaskSummary } from "@/lib/ai-types";

const sampleTasks: AiTaskSummary[] = [
  {
    id: "t-career",
    title: "Career Quest",
    intensity: 3,
    scheduledAt: null,
    done: false,
    timerMinutes: null,
  },
];

describe("AI server Gemini integration", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete (globalThis as { __cf_env__?: unknown }).__cf_env__;
    vi.restoreAllMocks();
  });

  it("uses x-goog-api-key header, skips thought parts, and cascades from gemini-3.6-flash to gemini-3-flash-preview", async () => {
    const calls: Array<{ url: string; headerKey: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ url, headerKey: headers.get("x-goog-api-key") });

      if (url.includes("gemini-3.6-flash")) {
        return new Response("busy", { status: 429 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal reasoning", thought: true },
                  {
                    text: JSON.stringify({
                      reply: "অ্যাসাইন করা হয়েছে",
                      autoApply: true,
                      actions: [
                        {
                          type: "create_task",
                          title: "মিটিং",
                          scheduledAt: "2026-12-09T12:00:00+06:00",
                          intensity: 3,
                          timerMinutes: null,
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const raw = await callGemini("test-key-123", "system", "আজ ১২টায় মিটিং");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toContain("gemini-3.6-flash:generateContent");
    expect(calls[0]?.url).not.toContain("test-key-123");
    expect(calls[0]?.headerKey).toBe("test-key-123");
    expect(calls[1]?.url).toContain("gemini-3-flash-preview:generateContent");

    const sanitized = sanitizeLlmResponse(raw, sampleTasks, "gemini", -360);
    expect(sanitized.actions[0]).toMatchObject({
      type: "create_task",
      title: "মিটিং",
      scheduledAt: "2026-12-09T06:00:00.000Z",
      intensity: 3,
    });
  });

  it("interprets naive local scheduledAt timestamps using user timezoneOffsetMinutes", () => {
    const res = sanitizeLlmResponse(
      {
        reply: "Done",
        autoApply: false,
        actions: [
          {
            type: "create_task",
            title: "Meeting",
            scheduledAt: "2026-12-09T12:00",
            intensity: 3,
            timerMinutes: null,
          },
        ],
      },
      sampleTasks,
      "gemini",
      -360, // UTC+06:00
    );

    expect(res.actions[0]).toMatchObject({
      type: "create_task",
      scheduledAt: "2026-12-09T06:00:00.000Z",
    });
  });

  it("reads GEMINI_API_KEY from Cloudflare __cf_env__ and falls back cleanly on network errors", async () => {
    (globalThis as { __cf_env__?: Record<string, unknown> }).__cf_env__ = {
      GEMINI_API_KEY: "test-cf-key",
    };

    globalThis.fetch = vi.fn().mockRejectedValue(new Error("network down")) as typeof fetch;

    const res = await executeAiCommand({
      message: "ক্যারিয়ার কোয়েস্ট হয়ে গেছে",
      tasks: sampleTasks,
      nowIso: "2026-12-08T18:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });

    expect(res.provider).toBe("local");
    expect(res.autoApply).toBe(true);
    expect(res.actions[0]).toMatchObject({
      type: "complete_task",
      taskId: "t-career",
    });
  });
});
