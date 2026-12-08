// Task + XP state, persisted to Supabase (tables: tasks, player_progress)
// with per-user localStorage snapshot cache and durable offline mutation queue
// so mobile sleep, flaky cellular, and brief offline periods never lose changes.
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { type Intensity, xpForIntensity } from "./game";

export interface Task {
  id: string;
  title: string;
  scheduledAt: string | null; // ISO
  intensity: Intensity;
  xp: number;
  done: boolean;
  completedAt: number | null;
  createdAt: number;
  timerMinutes: number | null;
  timerEndsAt: number | null;
  alarmFired: boolean;
  reminderFired: boolean;
}

export interface NewTaskInput {
  title: string;
  scheduledAt: string | null;
  intensity: Intensity;
  timerMinutes: number | null;
}

interface QuestState {
  tasks: Task[];
  xp: number;
}

const EMPTY: QuestState = { tasks: [], xp: 0 };

type Row = {
  id: string;
  title: string;
  scheduled_at: string | null;
  intensity: number;
  xp: number;
  done: boolean;
  completed_at: string | null;
  created_at: string;
  timer_minutes: number | null;
  timer_ends_at: string | null;
  alarm_fired: boolean;
  reminder_fired: boolean;
};

type CachedUser = {
  userId: string;
  email: string | null;
};

type CachedQuestSnapshot = QuestState & {
  updatedAt: number;
};

export type OutboxOp =
  | { kind: "insert_task"; task: Task; createdAtIso: string }
  | { kind: "update_task"; id: string; patch: Partial<Task> }
  | { kind: "delete_task"; id: string }
  | { kind: "delete_tasks"; ids: string[] }
  | { kind: "save_xp"; xp: number };

const LAST_USER_KEY = "timely:last-user";
const stateKey = (userId: string) => `timely:state:${userId}`;
const outboxKey = (userId: string) => `timely:outbox:${userId}`;

function safeReadJson<T>(key: string): T | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function safeWriteJson(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota / private mode storage errors
  }
}

function safeRemoveKey(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage removal errors
  }
}

function clearUserLocalData(userId?: string | null): void {
  const cached = safeReadJson<CachedUser>(LAST_USER_KEY);
  safeRemoveKey(LAST_USER_KEY);
  const ids = new Set([userId, cached?.userId].filter((id): id is string => Boolean(id)));
  for (const id of ids) {
    safeRemoveKey(stateKey(id));
    safeRemoveKey(outboxKey(id));
  }
}

function hasStoredSupabaseToken(): boolean {
  if (typeof window === "undefined") return false;
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith("sb-") && k.endsWith("-auth-token")) {
        const val = window.localStorage.getItem(k);
        if (val && val.length > 2) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

const ms = (v: string | null) => (v ? Date.parse(v) : null);
const iso = (v: number | null) => (v == null ? null : new Date(v).toISOString());

function clampIntensity(level: number): Intensity {
  const rounded = Math.round(level);
  if (rounded <= 1) return 1;
  if (rounded >= 5) return 5;
  return rounded as Intensity;
}

function fromRow(r: Row): Task {
  return {
    id: r.id,
    title: String(r.title ?? "").slice(0, 120),
    scheduledAt: r.scheduled_at,
    intensity: clampIntensity(Number(r.intensity ?? 2)),
    xp: Math.max(0, Math.floor(Number(r.xp ?? 0))),
    done: Boolean(r.done),
    completedAt: ms(r.completed_at),
    createdAt: Date.parse(r.created_at),
    timerMinutes: r.timer_minutes,
    timerEndsAt: ms(r.timer_ends_at),
    alarmFired: Boolean(r.alarm_fired),
    reminderFired: Boolean(r.reminder_fired),
  };
}

function toRow(p: Partial<Task>): Partial<Row> {
  const r: Partial<Row> = {};
  if ("title" in p) r.title = p.title;
  if ("scheduledAt" in p) r.scheduled_at = p.scheduledAt ?? null;
  if ("intensity" in p) r.intensity = p.intensity;
  if ("xp" in p) r.xp = p.xp;
  if ("done" in p) r.done = p.done;
  if ("completedAt" in p) r.completed_at = iso(p.completedAt ?? null);
  if ("timerMinutes" in p) r.timer_minutes = p.timerMinutes ?? null;
  if ("timerEndsAt" in p) r.timer_ends_at = iso(p.timerEndsAt ?? null);
  if ("alarmFired" in p) r.alarm_fired = p.alarmFired;
  if ("reminderFired" in p) r.reminder_fired = p.reminderFired;
  return r;
}

export function enqueueOutboxOp(queue: OutboxOp[], op: OutboxOp, lockFirst = false): OutboxOp[] {
  const head = lockFirst && queue.length > 0 ? [queue[0]!] : [];
  const tail = (lockFirst && queue.length > 0 ? queue.slice(1) : queue).map((item) => ({
    ...item,
  }));

  if (op.kind === "save_xp") {
    return [...head, ...tail.filter((item) => item.kind !== "save_xp"), op];
  }

  if (op.kind === "update_task") {
    const insertIdx = tail.findIndex(
      (item) => item.kind === "insert_task" && item.task.id === op.id,
    );
    if (insertIdx !== -1) {
      const existing = tail[insertIdx] as Extract<OutboxOp, { kind: "insert_task" }>;
      tail[insertIdx] = {
        ...existing,
        task: { ...existing.task, ...op.patch },
      };
      return [...head, ...tail];
    }

    const updateIdx = tail.findIndex((item) => item.kind === "update_task" && item.id === op.id);
    if (updateIdx !== -1) {
      const existing = tail[updateIdx] as Extract<OutboxOp, { kind: "update_task" }>;
      tail[updateIdx] = {
        ...existing,
        patch: { ...existing.patch, ...op.patch },
      };
      return [...head, ...tail];
    }

    return [...head, ...tail, op];
  }

  if (op.kind === "delete_task") {
    const hadPendingInsert = tail.some(
      (item) => item.kind === "insert_task" && item.task.id === op.id,
    );
    const filtered = tail.filter(
      (item) =>
        !(
          (item.kind === "insert_task" && item.task.id === op.id) ||
          (item.kind === "update_task" && item.id === op.id)
        ),
    );
    return hadPendingInsert ? [...head, ...filtered] : [...head, ...filtered, op];
  }

  if (op.kind === "delete_tasks") {
    const idSet = new Set(op.ids);
    const unsyncedInserts = new Set(
      tail
        .filter((item) => item.kind === "insert_task" && idSet.has(item.task.id))
        .map((item) => (item as Extract<OutboxOp, { kind: "insert_task" }>).task.id),
    );
    const filtered = tail.filter(
      (item) =>
        !(
          (item.kind === "insert_task" && idSet.has(item.task.id)) ||
          (item.kind === "update_task" && idSet.has(item.id))
        ),
    );
    const remainingIds = op.ids.filter((id) => !unsyncedInserts.has(id));
    return remainingIds.length
      ? [...head, ...filtered, { kind: "delete_tasks", ids: remainingIds }]
      : [...head, ...filtered];
  }

  return [...head, ...tail, op];
}

// Typed loosely so the store compiles before generated DB types refresh.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => supabase as any;

type SupabaseErrorLike = {
  message?: string;
  code?: string;
  status?: number;
  name?: string;
};

function isJwtExpiredError(err: SupabaseErrorLike | null | undefined): boolean {
  if (!err) return false;
  if (err.status === 401) return true;
  if (err.code === "PGRST301" || err.code === "PGRST303") return true;
  const msg = (err.message ?? "").toLowerCase();
  return msg.includes("jwt expired") || msg.includes("invalid jwt") || msg.includes("expired");
}

function isTransientNetworkError(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as SupabaseErrorLike;
  if (e.name === "AuthRetryableFetchError") return true;
  if (typeof e.status === "number") {
    if (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500) {
      return true;
    }
  }
  const msg = (e.message ?? "").toLowerCase();
  return (
    msg.includes("failed to fetch") ||
    msg.includes("network") ||
    msg.includes("load failed") ||
    msg.includes("fetch") ||
    msg.includes("timeout") ||
    msg.includes("abort") ||
    msg.includes("offline")
  );
}

function isInvalidRefreshError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as SupabaseErrorLike;
  if (isTransientNetworkError(e)) return false;
  const msg = (e.message ?? "").toLowerCase();
  return (
    msg.includes("invalid refresh token") ||
    msg.includes("refresh token not found") ||
    msg.includes("session not found") ||
    (typeof e.status === "number" && e.status >= 400 && e.status < 500)
  );
}

async function ensureValidAccessToken(): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  try {
    const { data } = await supabase.auth.getSession();
    const expMs = data.session?.expires_at ? data.session.expires_at * 1000 : 0;
    if (data.session && expMs > 0 && expMs - Date.now() < 60_000) {
      await supabase.auth.refreshSession();
    }
  } catch {
    // Callers handle network/auth errors on the actual DB operation
  }
}

async function executeOutboxOp(
  userId: string,
  op: OutboxOp,
): Promise<{ error: SupabaseErrorLike | null }> {
  if (op.kind === "insert_task") {
    return db()
      .from("tasks")
      .upsert(
        { id: op.task.id, user_id: userId, ...toRow(op.task), created_at: op.createdAtIso },
        { onConflict: "id" },
      );
  }
  if (op.kind === "update_task") {
    return db().from("tasks").update(toRow(op.patch)).eq("id", op.id).eq("user_id", userId);
  }
  if (op.kind === "delete_task") {
    return db().from("tasks").delete().eq("id", op.id).eq("user_id", userId);
  }
  if (op.kind === "delete_tasks") {
    return db().from("tasks").delete().in("id", op.ids).eq("user_id", userId);
  }
  return db()
    .from("player_progress")
    .upsert({ user_id: userId, xp: op.xp }, { onConflict: "user_id" });
}

async function loadRemoteState(userId: string): Promise<QuestState> {
  const [tasksRes, progRes] = await Promise.all([
    db().from("tasks").select("*").eq("user_id", userId).order("created_at"),
    db().from("player_progress").select("xp").eq("user_id", userId).maybeSingle(),
  ]);
  if (tasksRes.error) throw tasksRes.error;
  if (progRes.error) throw progRes.error;
  return {
    tasks: ((tasksRes.data ?? []) as Row[]).map(fromRow),
    xp: Math.max(0, Math.floor(Number(progRes.data?.xp ?? 0))),
  };
}

function reportPermanentError(message: string) {
  console.error("[quest-store]", message);
  toast.error("Couldn't save to the database", { description: message });
}

export interface ToggleResult {
  done: boolean;
  gained: number;
  xpBefore: number;
  xpAfter: number;
}

export function useQuestStore(userId: string | null) {
  const [state, setState] = useState<QuestState>(EMPTY);
  const [ready, setReady] = useState(false);
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const [pendingCount, setPendingCount] = useState(0);

  const ref = useRef(state);
  const outboxRef = useRef<OutboxOp[]>([]);
  const flushingRef = useRef(false);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const lastRemotePullRef = useRef(0);
  const mutationEpochRef = useRef(0);
  const activeUserRef = useRef<string | null>(userId);
  activeUserRef.current = userId;

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const persistSnapshot = useCallback((uid: string, next: QuestState) => {
    const snapshot: CachedQuestSnapshot = { ...next, updatedAt: Date.now() };
    safeWriteJson(stateKey(uid), snapshot);
  }, []);

  const persistOutbox = useCallback((uid: string, queue: OutboxOp[]) => {
    outboxRef.current = queue;
    setPendingCount(queue.length);
    if (queue.length === 0) safeRemoveKey(outboxKey(uid));
    else safeWriteJson(outboxKey(uid), queue);
  }, []);

  const commit = useCallback(
    (next: QuestState) => {
      ref.current = next;
      setState(next);
      if (activeUserRef.current) {
        persistSnapshot(activeUserRef.current, next);
      }
    },
    [persistSnapshot],
  );

  const pullRemoteState = useCallback(
    async (uid: string, force = false) => {
      if (activeUserRef.current !== uid) return;
      if (outboxRef.current.length > 0) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const now = Date.now();
      if (!force && now - lastRemotePullRef.current < 15_000) return;

      const epochAtStart = mutationEpochRef.current;
      try {
        await ensureValidAccessToken();
        let loaded: QuestState;
        try {
          loaded = await loadRemoteState(uid);
        } catch (err) {
          if (isJwtExpiredError(err as SupabaseErrorLike)) {
            await supabase.auth.refreshSession();
            loaded = await loadRemoteState(uid);
          } else {
            throw err;
          }
        }
        if (activeUserRef.current !== uid) return;
        if (outboxRef.current.length > 0 || mutationEpochRef.current !== epochAtStart) {
          return;
        }
        lastRemotePullRef.current = Date.now();
        ref.current = loaded;
        setState(loaded);
        persistSnapshot(uid, loaded);
        setReady(true);
      } catch (err: unknown) {
        if (activeUserRef.current !== uid) return;
        if (!isTransientNetworkError(err)) {
          console.error("[quest-store] loadRemoteState failed", err);
          toast.error("Couldn't load your quests", {
            description: err instanceof Error ? err.message : "Please refresh and try again.",
          });
        }
        setReady(true);
      }
    },
    [persistSnapshot],
  );

  const flushOutboxRef = useRef<() => Promise<void>>(async () => {});

  const scheduleRetry = useCallback(() => {
    clearRetryTimer();
    if (typeof window === "undefined" || outboxRef.current.length === 0) return;
    const delays = [3_000, 8_000, 20_000, 45_000];
    const delay = delays[Math.min(retryCountRef.current, delays.length - 1)] ?? 45_000;
    retryCountRef.current += 1;
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      void flushOutboxRef.current();
    }, delay);
  }, [clearRetryTimer]);

  const flushOutbox = useCallback(async () => {
    const uid = activeUserRef.current;
    if (!uid || flushingRef.current || outboxRef.current.length === 0) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;

    flushingRef.current = true;
    clearRetryTimer();
    try {
      await ensureValidAccessToken();
      while (activeUserRef.current === uid && outboxRef.current.length > 0) {
        const op = outboxRef.current[0]!;
        let result = await executeOutboxOp(uid, op);

        if (result.error && isJwtExpiredError(result.error)) {
          const refreshed = await supabase.auth.refreshSession().catch(() => null);
          if (refreshed?.data?.session) {
            result = await executeOutboxOp(uid, op);
          }
        }

        if (activeUserRef.current !== uid) return;

        if (!result.error) {
          retryCountRef.current = 0;
          persistOutbox(uid, outboxRef.current.slice(1));
          continue;
        }

        if (isTransientNetworkError(result.error) || isJwtExpiredError(result.error)) {
          scheduleRetry();
          return;
        }

        reportPermanentError(result.error.message ?? "Database rejected update");
        persistOutbox(uid, outboxRef.current.slice(1));
      }

      if (activeUserRef.current === uid && outboxRef.current.length === 0) {
        await pullRemoteState(uid, true);
      }
    } catch (err: unknown) {
      if (isTransientNetworkError(err)) {
        scheduleRetry();
      } else {
        reportPermanentError(err instanceof Error ? err.message : "Network error");
      }
    } finally {
      flushingRef.current = false;
    }
  }, [clearRetryTimer, persistOutbox, pullRemoteState, scheduleRetry]);

  flushOutboxRef.current = flushOutbox;

  const enqueueAndFlush = useCallback(
    (ops: OutboxOp[]) => {
      const uid = activeUserRef.current;
      if (!uid) return;
      mutationEpochRef.current += 1;
      let nextQueue = outboxRef.current;
      for (const op of ops) {
        nextQueue = enqueueOutboxOp(nextQueue, op, flushingRef.current);
      }
      persistOutbox(uid, nextQueue);
      void flushOutbox();
    },
    [flushOutbox, persistOutbox],
  );

  useEffect(() => {
    clearRetryTimer();
    flushingRef.current = false;
    retryCountRef.current = 0;
    lastRemotePullRef.current = 0;

    if (!userId) {
      ref.current = EMPTY;
      setState(EMPTY);
      outboxRef.current = [];
      setPendingCount(0);
      setReady(false);
      return;
    }

    const cachedSnapshot = safeReadJson<CachedQuestSnapshot>(stateKey(userId));
    const cachedOutbox = safeReadJson<OutboxOp[]>(outboxKey(userId));
    const initialOutbox = Array.isArray(cachedOutbox) ? cachedOutbox : [];
    outboxRef.current = initialOutbox;
    setPendingCount(initialOutbox.length);

    if (cachedSnapshot && Array.isArray(cachedSnapshot.tasks)) {
      const restored: QuestState = {
        tasks: cachedSnapshot.tasks,
        xp: Math.max(0, Math.floor(Number(cachedSnapshot.xp ?? 0))),
      };
      ref.current = restored;
      setState(restored);
      setReady(true);
    } else {
      ref.current = EMPTY;
      setState(EMPTY);
      setReady(false);
    }

    if (initialOutbox.length > 0) {
      void flushOutbox();
    } else {
      void pullRemoteState(userId, true);
    }

    const onOnline = () => {
      setOnline(true);
      retryCountRef.current = 0;
      if (outboxRef.current.length > 0) void flushOutbox();
      else void pullRemoteState(userId, true);
    };
    const onOffline = () => setOnline(false);
    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined") setOnline(navigator.onLine);
      if (outboxRef.current.length > 0) void flushOutbox();
      else void pullRemoteState(userId, false);
    };

    const { data: authSub } = supabase.auth.onAuthStateChange((event) => {
      if (event === "TOKEN_REFRESHED" || event === "SIGNED_IN") {
        if (outboxRef.current.length > 0) void flushOutbox();
      }
    });

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);

    return () => {
      clearRetryTimer();
      authSub.subscription.unsubscribe();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [clearRetryTimer, flushOutbox, pullRemoteState, userId]);

  const updateTask = useCallback(
    (id: string, patch: Partial<Task>) => {
      const s = ref.current;
      commit({ ...s, tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
      enqueueAndFlush([{ kind: "update_task", id, patch }]);
    },
    [commit, enqueueAndFlush],
  );

  const addTask = useCallback(
    (input: NewTaskInput): Task | null => {
      if (!userId) return null;
      const now = Date.now();
      const intensity = clampIntensity(input.intensity);
      const task: Task = {
        id: crypto.randomUUID(),
        title: input.title.trim().slice(0, 120),
        scheduledAt: input.scheduledAt,
        intensity,
        xp: xpForIntensity(intensity),
        done: false,
        completedAt: null,
        createdAt: now,
        timerMinutes: input.timerMinutes,
        timerEndsAt: input.timerMinutes ? now + input.timerMinutes * 60_000 : null,
        alarmFired: false,
        // A time already in the past won't ring right away.
        reminderFired: input.scheduledAt ? Date.parse(input.scheduledAt) <= now : false,
      };
      const s = ref.current;
      commit({ ...s, tasks: [...s.tasks, task] });
      enqueueAndFlush([{ kind: "insert_task", task, createdAtIso: iso(now)! }]);
      return task;
    },
    [commit, enqueueAndFlush, userId],
  );

  const toggleTask = useCallback(
    (id: string): ToggleResult | null => {
      const s = ref.current;
      const task = s.tasks.find((t) => t.id === id);
      if (!task) return null;
      const done = !task.done;
      const delta = done ? task.xp : -task.xp;
      const xpAfter = Math.max(0, s.xp + delta);
      const patch: Partial<Task> = {
        done,
        completedAt: done ? Date.now() : null,
        timerEndsAt: done ? null : task.timerEndsAt,
      };
      commit({ xp: xpAfter, tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
      enqueueAndFlush([
        { kind: "update_task", id, patch },
        { kind: "save_xp", xp: xpAfter },
      ]);
      return { done, gained: delta, xpBefore: s.xp, xpAfter };
    },
    [commit, enqueueAndFlush],
  );

  const deleteTask = useCallback(
    (id: string) => {
      const s = ref.current;
      commit({ ...s, tasks: s.tasks.filter((t) => t.id !== id) });
      enqueueAndFlush([{ kind: "delete_task", id }]);
    },
    [commit, enqueueAndFlush],
  );

  const clearCompleted = useCallback(() => {
    const s = ref.current;
    const ids = s.tasks.filter((t) => t.done).map((t) => t.id);
    if (!ids.length) return;
    commit({ ...s, tasks: s.tasks.filter((t) => !t.done) });
    enqueueAndFlush([{ kind: "delete_tasks", ids }]);
  }, [commit, enqueueAndFlush]);

  const startTimer = useCallback(
    (id: string, minutes: number) =>
      updateTask(id, {
        timerMinutes: minutes,
        timerEndsAt: Date.now() + minutes * 60_000,
        alarmFired: false,
      }),
    [updateTask],
  );

  const cancelTimer = useCallback(
    (id: string) => updateTask(id, { timerEndsAt: null, alarmFired: false }),
    [updateTask],
  );

  const markAlarmFired = useCallback(
    (id: string) => updateTask(id, { alarmFired: true, timerEndsAt: null }),
    [updateTask],
  );

  const markReminderFired = useCallback(
    (id: string) => updateTask(id, { reminderFired: true }),
    [updateTask],
  );

  return {
    ready,
    online,
    pendingCount,
    tasks: state.tasks,
    xp: state.xp,
    addTask,
    toggleTask,
    deleteTask,
    clearCompleted,
    startTimer,
    cancelTimer,
    markAlarmFired,
    markReminderFired,
  };
}

export function parseAuthCallbackError(hash: string, search: string): string | null {
  const read = (raw: string) => {
    const cleaned = raw.replace(/^[?#]/, "");
    if (!cleaned) return null;
    const params = new URLSearchParams(cleaned);
    const desc = params.get("error_description");
    if (desc) return desc;
    const code = params.get("error_code") ?? params.get("error");
    return code ? `Authentication failed (${code})` : null;
  };
  return read(hash) ?? read(search);
}

/** Current signed-in user id (undefined while checking). */
export function useAuthUser() {
  const [userId, setUserId] = useState<string | null | undefined>(undefined);
  const [email, setEmail] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [recoveryMode, setRecoveryMode] = useState(false);

  const activeUserIdRef = useRef<string | null | undefined>(undefined);
  const offlineFallbackRef = useRef(false);
  const lastRefreshAttemptRef = useRef(0);

  useEffect(() => {
    let active = true;
    let preserveCallbackError = false;
    const callbackError =
      typeof window !== "undefined"
        ? parseAuthCallbackError(window.location.hash, window.location.search)
        : null;
    if (callbackError) {
      preserveCallbackError = true;
      setAuthError(callbackError);
      window.history.replaceState(null, "", window.location.pathname);
    }

    const applySession = (session: { user: { id: string; email?: string | null } } | null) => {
      offlineFallbackRef.current = false;
      const nextId = session?.user.id ?? null;
      const nextEmail = session?.user.email ?? null;
      activeUserIdRef.current = nextId;
      setUserId(nextId);
      setEmail(nextEmail);
      if (nextId) {
        safeWriteJson(LAST_USER_KEY, { userId: nextId, email: nextEmail } satisfies CachedUser);
      }
    };

    const tryOfflineFallback = (err: unknown): boolean => {
      if (!isTransientNetworkError(err)) return false;
      const cached = safeReadJson<CachedUser>(LAST_USER_KEY);
      if (!cached?.userId || !hasStoredSupabaseToken()) return false;
      offlineFallbackRef.current = true;
      activeUserIdRef.current = cached.userId;
      setUserId(cached.userId);
      setEmail(cached.email ?? null);
      setAuthError(null);
      return true;
    };

    const checkSession = async (forceRefresh = false) => {
      if (!active) return;
      try {
        const { data, error } = await supabase.auth.getSession();
        if (!active) return;
        if (error) {
          if (tryOfflineFallback(error)) return;
          if (isInvalidRefreshError(error)) {
            clearUserLocalData(activeUserIdRef.current);
          }
          console.error("[quest-store] getSession failed", error);
          setAuthError(error.message);
          applySession(null);
          return;
        }
        if (data.session) {
          applySession(data.session);
          const expMs = data.session.expires_at ? data.session.expires_at * 1000 : 0;
          if (forceRefresh && expMs > 0 && expMs - Date.now() < 120_000) {
            void supabase.auth.refreshSession().catch(() => {});
          }
          return;
        }
        if (forceRefresh && offlineFallbackRef.current) {
          const refreshed = await supabase.auth.refreshSession();
          if (!active) return;
          if (refreshed.data.session) {
            applySession(refreshed.data.session);
            setAuthError(null);
            return;
          }
          if (refreshed.error && tryOfflineFallback(refreshed.error)) return;
          if (refreshed.error && isInvalidRefreshError(refreshed.error)) {
            clearUserLocalData(activeUserIdRef.current);
          }
        }
        applySession(null);
      } catch (err: unknown) {
        if (!active) return;
        if (tryOfflineFallback(err)) return;
        console.error("[quest-store] getSession threw", err);
        setAuthError(err instanceof Error ? err.message : "Unable to check your session.");
        applySession(null);
      }
    };

    try {
      void checkSession(false);

      const { data } = supabase.auth.onAuthStateChange((event, session) => {
        if (!active) return;
        if (event === "PASSWORD_RECOVERY") {
          preserveCallbackError = false;
          setRecoveryMode(true);
          setAuthError(null);
          applySession(session);
          return;
        }
        if (event === "SIGNED_OUT") {
          setRecoveryMode(false);
          clearUserLocalData(activeUserIdRef.current);
        }
        if (
          event !== "INITIAL_SESSION" &&
          event !== "SIGNED_IN" &&
          event !== "SIGNED_OUT" &&
          event !== "TOKEN_REFRESHED" &&
          event !== "USER_UPDATED"
        ) {
          return;
        }
        if (session || !preserveCallbackError) {
          preserveCallbackError = false;
          setAuthError(null);
        }
        applySession(session);
      });

      const onVisibility = () => {
        if (document.visibilityState === "visible") {
          if (typeof supabase.auth.startAutoRefresh === "function") {
            void supabase.auth.startAutoRefresh();
          }
          const now = Date.now();
          if (offlineFallbackRef.current || now - lastRefreshAttemptRef.current > 10_000) {
            lastRefreshAttemptRef.current = now;
            void checkSession(true);
          }
        } else if (typeof supabase.auth.stopAutoRefresh === "function") {
          void supabase.auth.stopAutoRefresh();
        }
      };

      const onReconnect = () => {
        const now = Date.now();
        if (offlineFallbackRef.current || now - lastRefreshAttemptRef.current > 10_000) {
          lastRefreshAttemptRef.current = now;
          void checkSession(true);
        }
      };

      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", onReconnect);
      window.addEventListener("online", onReconnect);

      return () => {
        active = false;
        data.subscription.unsubscribe();
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", onReconnect);
        window.removeEventListener("online", onReconnect);
      };
    } catch (err: unknown) {
      console.error("[quest-store] auth init failed", err);
      if (!tryOfflineFallback(err)) {
        setAuthError(err instanceof Error ? err.message : "Unable to initialize authentication.");
        applySession(null);
      }
      return () => {
        active = false;
      };
    }
  }, []);

  const signOut = useCallback(async () => {
    const uid = activeUserIdRef.current;
    clearUserLocalData(uid);
    offlineFallbackRef.current = false;
    activeUserIdRef.current = null;
    try {
      return await supabase.auth.signOut();
    } catch {
      return { error: null };
    }
  }, []);

  return {
    userId,
    email,
    authError,
    recoveryMode,
    clearRecoveryMode: () => setRecoveryMode(false),
    signOut,
  };
}

export async function signIn(email: string, password: string) {
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  return error?.message ?? null;
}

export async function signUp(email: string, password: string) {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { emailRedirectTo: window.location.origin },
  });
  if (error) return { error: error.message, needsConfirm: false };
  return { error: null, needsConfirm: !data.session };
}

export async function resetPassword(email: string) {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin,
  });
  return error?.message ?? null;
}

export async function updatePassword(password: string) {
  const { error } = await supabase.auth.updateUser({ password });
  return error?.message ?? null;
}

export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const syncNow = () => setNow(Date.now());
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncNow();
      }
    };
    const id = window.setInterval(syncNow, intervalMs);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", syncNow);
    window.addEventListener("pageshow", syncNow);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", syncNow);
      window.removeEventListener("pageshow", syncNow);
    };
  }, [intervalMs]);
  return now;
}
