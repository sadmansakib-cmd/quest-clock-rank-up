import { useEffect, useRef, useState, type FormEvent } from "react";
import { format } from "date-fns";
import {
  Calendar,
  Check,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  Send,
  Timer,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { runAiAssistant } from "@/lib/ai-assistant.server";
import { parseCommandLocally, stripMissMinutesWake } from "@/lib/ai-local-parser";
import type { AiAction, AiAssistantResponse, AiProvider } from "@/lib/ai-types";
import { INTENSITY_LEVELS } from "@/lib/game";
import { requestNotificationPermission } from "@/lib/notifications";
import type { NewTaskInput, Task } from "@/lib/quest-store";
import { unlockAudio } from "@/lib/sound";
import { cn } from "@/lib/utils";
import { IntensityTag } from "./IntensityPips";

interface SpeechRecognitionResultEventLike {
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [altIndex: number]: { transcript: string } | undefined;
    };
  };
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: SpeechRecognitionResultEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tasks: Task[];
  onAddTask: (input: NewTaskInput) => Task | null;
  onToggleTask: (id: string) => void;
  onStartTimer: (id: string, minutes: number) => void;
  onDeleteTask: (id: string) => void;
}

interface AppliedEntry {
  action: AiAction;
  createdTaskId?: string;
}

const EXAMPLES = [
  "Hey Miss Minutes, meeting today 12pm hard — assign",
  "আজ ১২:০০ টায় মিটিং আছে, হার্ড — অ্যাসাইন করো",
  "Career Quest is done",
  "ক্যারিয়ার কোয়েস্ট হয়ে গেছে",
];

const PROVIDER_LABEL: Record<AiProvider, string> = {
  gemini: "Gemini",
  "workers-ai": "Cloudflare AI",
  openai: "OpenAI",
  local: "Local",
};

function isSimpleConfirm(text: string): boolean {
  const cleaned = stripMissMinutesWake(text);
  return /^(অ্যাসাইন|এসাইন|অ্যাসাইন\s*করে\s*দাও|অ্যাসাইন\s*করো|assign|confirm|apply|ok|okay|yes|yep|sure|do\s*it|save|হ্যাঁ|জি|ঠিক\s*আছে|করে\s*দাও)\s*[.!।]*$/i.test(
    cleaned,
  );
}

export function AiAssistantDialog({
  open,
  onOpenChange,
  tasks,
  onAddTask,
  onToggleTask,
  onStartTimer,
  onDeleteTask,
}: Props) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceLang, setVoiceLang] = useState<"bn-BD" | "en-US">("bn-BD");
  const [speechSupported, setSpeechSupported] = useState(false);
  const [result, setResult] = useState<AiAssistantResponse | null>(null);
  const [pendingActions, setPendingActions] = useState<AiAction[]>([]);
  const [appliedEntries, setAppliedEntries] = useState<AppliedEntry[]>([]);

  const recRef = useRef<SpeechRecognitionLike | null>(null);

  useEffect(() => {
    setSpeechSupported(Boolean(getSpeechCtor()));
  }, []);

  useEffect(() => {
    if (!open && recRef.current) {
      try {
        recRef.current.stop();
      } catch {
        // Ignore stop errors
      }
      setListening(false);
    }
  }, [open]);

  const applyActions = (actions: AiAction[]) => {
    if (actions.length === 0) return;
    unlockAudio();
    const applied: AppliedEntry[] = [];

    for (const action of actions) {
      if (action.type === "create_task") {
        if (action.timerMinutes || action.scheduledAt) {
          void requestNotificationPermission();
        }
        const created = onAddTask({
          title: action.title,
          scheduledAt: action.scheduledAt,
          intensity: action.intensity,
          timerMinutes: action.timerMinutes,
        });
        if (created) {
          applied.push({ action, createdTaskId: created.id });
          toast.success("Task assigned", { description: created.title });
        }
      } else if (action.type === "complete_task" || action.type === "uncomplete_task") {
        const current = tasks.find((t) => t.id === action.taskId);
        const targetDone = action.type === "complete_task";
        if (current && current.done !== targetDone) {
          onToggleTask(action.taskId);
        } else if (current) {
          toast.info(`"${current.title}" is already ${targetDone ? "completed" : "active"}`);
        }
        applied.push({ action });
      } else if (action.type === "start_timer") {
        void requestNotificationPermission();
        onStartTimer(action.taskId, action.timerMinutes);
        toast.success(`Timer started (${action.timerMinutes}m)`, { description: action.title });
        applied.push({ action });
      } else if (action.type === "delete_task") {
        onDeleteTask(action.taskId);
        toast("Task deleted", { description: action.title });
        applied.push({ action });
      }
    }

    setPendingActions([]);
    setAppliedEntries(applied);
  };

  const undoEntry = (entry: AppliedEntry) => {
    if (entry.action.type === "create_task" && entry.createdTaskId) {
      onDeleteTask(entry.createdTaskId);
      toast("Undone", { description: `Removed "${entry.action.title}"` });
    } else if (entry.action.type === "complete_task" || entry.action.type === "uncomplete_task") {
      onToggleTask(entry.action.taskId);
    }
    setAppliedEntries((prev) => prev.filter((item) => item !== entry));
  };

  const toggleVoice = () => {
    if (listening && recRef.current) {
      try {
        recRef.current.stop();
      } catch {
        // Ignore
      }
      setListening(false);
      return;
    }

    const Ctor = getSpeechCtor();
    if (!Ctor) return;

    const rec = new Ctor();
    rec.lang = voiceLang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = (event) => {
      let transcript = "";
      for (let i = 0; i < event.results.length; i += 1) {
        transcript += event.results[i]?.[0]?.transcript ?? "";
      }
      setInput(transcript.trim());
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);

    recRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      setListening(false);
    }
  };

  const runPrompt = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || busy) return;

    if (pendingActions.length > 0 && isSimpleConfirm(trimmed)) {
      applyActions(pendingActions);
      setInput("");
      return;
    }

    setBusy(true);
    setAppliedEntries([]);

    const now = new Date();
    const compactTasks = tasks.slice(0, 60).map((t) => ({
      id: t.id,
      title: t.title,
      intensity: t.intensity,
      scheduledAt: t.scheduledAt,
      done: t.done,
      timerMinutes: t.timerMinutes,
    }));

    const messageWithDraft =
      pendingActions.length > 0
        ? `${trimmed}\n[Current draft action JSON: ${JSON.stringify(pendingActions[0])}]`
        : trimmed;

    const reqPayload = {
      message: messageWithDraft,
      tasks: compactTasks,
      nowIso: now.toISOString(),
      timezoneOffsetMinutes: now.getTimezoneOffset(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    };

    try {
      let response: AiAssistantResponse;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        response = parseCommandLocally({ ...reqPayload, message: trimmed });
      } else {
        try {
          const { data } = await supabase.auth.getSession();
          const token = data.session?.access_token;
          if (!token) {
            response = parseCommandLocally({ ...reqPayload, message: trimmed });
          } else {
            response = await runAiAssistant({
              data: reqPayload,
              headers: { Authorization: `Bearer ${token}` },
            });
          }
        } catch {
          response = parseCommandLocally({ ...reqPayload, message: trimmed });
        }
      }

      setResult(response);
      setInput("");
      if (response.autoApply && response.actions.length > 0) {
        applyActions(response.actions);
      } else {
        setPendingActions(response.actions);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runPrompt(input);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100%-2rem)] max-h-[90dvh] max-w-md overflow-y-auto rounded-2xl border-border bg-popover">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <img
              src="/logo.png"
              alt="Miss Minutes"
              className="size-10 shrink-0 rounded-xl bg-primary/10 object-contain p-0.5 ring-1 ring-primary/30"
            />
            <div>
              <DialogTitle className="font-display text-lg">Miss Minutes</DialogTitle>
              <DialogDescription className="text-xs">
                Bangla বা English — বলুন বা লিখুন, আমি অ্যাসাইন ও কমপ্লিট সব করে দেবো।
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-2">
            <textarea
              rows={3}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void runPrompt(input);
                }
              }}
              placeholder='যেমন: "Miss Minutes, meeting at 3pm hard — assign" বা "ক্যারিয়ার কোয়েস্ট হয়ে গেছে"'
              aria-label="AI prompt"
              className="w-full resize-none rounded-xl border border-input bg-surface px-3 py-2.5 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm"
            />
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {speechSupported && (
                  <>
                    <Button
                      type="button"
                      variant={listening ? "destructive" : "hud"}
                      size="icon"
                      onClick={toggleVoice}
                      aria-label={listening ? "Stop voice input" : "Start voice input"}
                      className={cn("size-11 rounded-xl", listening && "animate-pulse")}
                    >
                      {listening ? <MicOff className="size-4" /> : <Mic className="size-4" />}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setVoiceLang((l) => (l === "bn-BD" ? "en-US" : "bn-BD"))}
                      className="h-11 rounded-xl px-2.5 text-xs text-muted-foreground"
                      aria-label="Switch voice language"
                    >
                      {voiceLang === "bn-BD" ? "বাং" : "EN"}
                    </Button>
                  </>
                )}
              </div>
              <Button
                type="submit"
                variant="hero"
                size="lg"
                disabled={!input.trim() || busy}
                className="h-11 rounded-xl px-5"
              >
                {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                <span>
                  {pendingActions.length > 0 && isSimpleConfirm(input) ? "Assign" : "Send"}
                </span>
              </Button>
            </div>
          </div>
        </form>

        {!result && (
          <div className="space-y-1.5">
            <p className="text-[11px] font-medium text-muted-foreground">Try saying or tapping:</p>
            <div className="flex flex-wrap gap-1.5">
              {EXAMPLES.map((ex) => (
                <button
                  key={ex}
                  type="button"
                  onClick={() => void runPrompt(ex)}
                  className="min-h-10 rounded-xl border border-border bg-surface px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                >
                  {ex}
                </button>
              ))}
            </div>
          </div>
        )}

        {result && (
          <div className="space-y-3 rounded-xl border border-border bg-card p-3.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm text-foreground">{result.reply}</p>
              <span className="shrink-0 rounded-md bg-secondary px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                {PROVIDER_LABEL[result.provider]}
              </span>
            </div>

            {pendingActions.length > 0 && (
              <div className="space-y-2.5">
                {pendingActions.map((action, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-primary/40 bg-surface p-3 text-xs space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-foreground">{action.title}</span>
                      {action.type === "create_task" && <IntensityTag level={action.intensity} />}
                    </div>
                    {action.type === "create_task" && (
                      <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                        {action.scheduledAt && (
                          <span className="inline-flex items-center gap-1">
                            <Calendar className="size-3.5" />
                            {format(new Date(action.scheduledAt), "EEE, d MMM · HH:mm")}
                          </span>
                        )}
                        {action.timerMinutes && (
                          <span className="inline-flex items-center gap-1">
                            <Timer className="size-3.5" />
                            {action.timerMinutes}m timer
                          </span>
                        )}
                        <span>
                          ★ {INTENSITY_LEVELS.find((l) => l.level === action.intensity)?.xp ?? 20}{" "}
                          XP
                        </span>
                      </div>
                    )}
                  </div>
                ))}
                <Button
                  type="button"
                  variant="hero"
                  size="lg"
                  className="h-11 w-full rounded-xl"
                  onClick={() => applyActions(pendingActions)}
                >
                  <Check className="size-4" />
                  {pendingActions[0]?.type === "delete_task"
                    ? "Confirm Delete"
                    : "Assign to Timely"}
                </Button>
              </div>
            )}

            {appliedEntries.length > 0 && (
              <div className="space-y-2">
                {appliedEntries.map((entry, idx) => (
                  <div
                    key={idx}
                    className="flex items-center justify-between gap-2 rounded-xl border border-success/40 bg-success/10 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {entry.action.type === "delete_task" ? (
                        <Trash2 className="size-4 shrink-0 text-destructive" />
                      ) : (
                        <Check className="size-4 shrink-0 text-success" />
                      )}
                      <span className="truncate font-medium text-foreground">
                        {entry.action.title}
                      </span>
                    </div>
                    {entry.action.type !== "delete_task" && entry.action.type !== "start_timer" && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => undoEntry(entry)}
                        className="h-9 shrink-0 rounded-lg px-2.5 text-xs"
                      >
                        <RotateCcw className="size-3.5" /> Undo
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
