import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueOutboxOp, type OutboxOp, type Task } from "@/lib/quest-store";
import keepaliveTask from "@/server/keepalive-task";

const { mockAuth, mockFrom } = vi.hoisted(() => ({
  mockAuth: {
    getSession: vi.fn(),
    refreshSession: vi.fn(),
    onAuthStateChange: vi.fn(),
    startAutoRefresh: vi.fn(),
    stopAutoRefresh: vi.fn(),
    signOut: vi.fn(),
  },
  mockFrom: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: mockAuth,
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

describe("quest-store offline outbox & reliability", () => {
  const sampleTask: Task = {
    id: "task-1",
    title: "Run 5k",
    scheduledAt: null,
    intensity: 2,
    xp: 20,
    done: false,
    completedAt: null,
    createdAt: 1000,
    timerMinutes: null,
    timerEndsAt: null,
    alarmFired: false,
    reminderFired: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    mockAuth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("coalesces offline mutations in outbox without losing latest state", () => {
    let q: OutboxOp[] = [];
    q = enqueueOutboxOp(q, {
      kind: "insert_task",
      task: sampleTask,
      createdAtIso: "2026-12-08T10:00:00.000Z",
    });
    q = enqueueOutboxOp(q, {
      kind: "update_task",
      id: "task-1",
      patch: { done: true, completedAt: 2000 },
    });
    q = enqueueOutboxOp(q, { kind: "save_xp", xp: 20 });
    q = enqueueOutboxOp(q, { kind: "save_xp", xp: 40 });

    expect(q).toHaveLength(2);
    expect(q[0]).toMatchObject({
      kind: "insert_task",
      task: { id: "task-1", done: true, completedAt: 2000 },
    });
    expect(q[1]).toEqual({ kind: "save_xp", xp: 40 });

    // Deleting an unsynced insert cancels the pending insert completely
    const afterDelete = enqueueOutboxOp(q, { kind: "delete_task", id: "task-1" });
    expect(afterDelete).toEqual([{ kind: "save_xp", xp: 40 }]);
  });

  it("preserves in-flight head op when lockFirst=true", () => {
    const initial: OutboxOp[] = [{ kind: "update_task", id: "task-1", patch: { done: true } }];
    const next = enqueueOutboxOp(
      initial,
      { kind: "update_task", id: "task-1", patch: { done: false } },
      true,
    );
    expect(next).toEqual([
      { kind: "update_task", id: "task-1", patch: { done: true } },
      { kind: "update_task", id: "task-1", patch: { done: false } },
    ]);
  });

  it("keeps cached user signed in on transient network error during getSession", async () => {
    const { useAuthUser } = await import("@/lib/quest-store");
    window.localStorage.setItem(
      "timely:last-user",
      JSON.stringify({ userId: "user-123", email: "user@example.com" }),
    );
    window.localStorage.setItem("sb-cmhcohxyetybvcmrmnbb-auth-token", '{"refresh_token":"rt"}');
    mockAuth.getSession.mockResolvedValueOnce({
      data: { session: null },
      error: { name: "AuthRetryableFetchError", message: "Failed to fetch", status: 0 },
    });

    const { result } = renderHook(() => useAuthUser());

    await waitFor(() => {
      expect(result.current.userId).toBe("user-123");
    });
    expect(result.current.email).toBe("user@example.com");
    expect(result.current.authError).toBeNull();
  });

  it("clears cached user data on explicit signOut", async () => {
    const { useAuthUser } = await import("@/lib/quest-store");
    window.localStorage.setItem(
      "timely:last-user",
      JSON.stringify({ userId: "user-123", email: "user@example.com" }),
    );
    window.localStorage.setItem(
      "timely:state:user-123",
      JSON.stringify({ tasks: [sampleTask], xp: 20, updatedAt: 1000 }),
    );
    window.localStorage.setItem(
      "timely:outbox:user-123",
      JSON.stringify([{ kind: "save_xp", xp: 20 }]),
    );
    mockAuth.getSession.mockResolvedValueOnce({
      data: { session: { user: { id: "user-123", email: "user@example.com" } } },
      error: null,
    });
    mockAuth.signOut.mockResolvedValueOnce({ error: null });

    const { result } = renderHook(() => useAuthUser());
    await waitFor(() => expect(result.current.userId).toBe("user-123"));

    await act(async () => {
      await result.current.signOut();
    });

    expect(window.localStorage.getItem("timely:last-user")).toBeNull();
    expect(window.localStorage.getItem("timely:state:user-123")).toBeNull();
    expect(window.localStorage.getItem("timely:outbox:user-123")).toBeNull();
  });

  it("queues writes when offline and flushes them on reconnect after refreshing expired JWT", async () => {
    const { useQuestStore } = await import("@/lib/quest-store");
    window.localStorage.setItem(
      "timely:state:user-123",
      JSON.stringify({ tasks: [], xp: 0, updatedAt: 1000 }),
    );
    mockAuth.getSession.mockResolvedValue({
      data: {
        session: {
          user: { id: "user-123", email: "user@example.com" },
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      },
      error: null,
    });
    mockAuth.refreshSession.mockResolvedValue({
      data: { session: { user: { id: "user-123" } } },
      error: null,
    });

    const remoteTasks: Record<string, unknown>[] = [];
    let upsertCalls = 0;

    mockFrom.mockImplementation((table: string) => {
      if (table === "tasks") {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: remoteTasks, error: null }),
            }),
          }),
          upsert: async (row: Record<string, unknown>) => {
            upsertCalls += 1;
            if (upsertCalls === 1) {
              return { error: { message: "JWT expired", code: "PGRST301", status: 401 } };
            }
            remoteTasks.push(row);
            return { error: null };
          },
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { xp: 0 }, error: null }),
          }),
        }),
        upsert: async () => ({ error: null }),
      };
    });

    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    const { result } = renderHook(() => useQuestStore("user-123"));
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      result.current.addTask({
        title: "Offline task",
        scheduledAt: null,
        intensity: 2,
        timerMinutes: null,
      });
    });

    expect(result.current.tasks).toHaveLength(1);
    expect(result.current.pendingCount).toBe(1);

    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => {
      expect(result.current.pendingCount).toBe(0);
    });
    expect(mockAuth.refreshSession).toHaveBeenCalledTimes(1);
    expect(remoteTasks).toHaveLength(1);
  });
});

describe("supabase keepalive scheduled task", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pings Supabase REST and Auth health endpoints cleanly", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const out = await keepaliveTask.run({
      name: "supabase:keepalive",
      payload: {},
      context: {
        cloudflare: {
          env: {
            SUPABASE_URL: "https://example.supabase.co",
            SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
          },
        },
      },
    });

    expect(out).toEqual({ result: { ok: true, restStatus: 200, authStatus: 200 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://example.supabase.co/rest/v1/",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ apikey: "sb_publishable_test" }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://example.supabase.co/auth/v1/health",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ apikey: "sb_publishable_test" }),
      }),
    );
  });
});
