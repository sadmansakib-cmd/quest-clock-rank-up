import type { Intensity } from "./game";

export interface AiTaskSummary {
  id: string;
  title: string;
  intensity: Intensity;
  scheduledAt: string | null;
  done: boolean;
  timerMinutes: number | null;
}

export type AiAction =
  | {
      type: "create_task";
      title: string;
      scheduledAt: string | null;
      intensity: Intensity;
      timerMinutes: number | null;
    }
  | {
      type: "complete_task";
      taskId: string;
      title: string;
    }
  | {
      type: "uncomplete_task";
      taskId: string;
      title: string;
    }
  | {
      type: "start_timer";
      taskId: string;
      title: string;
      timerMinutes: number;
    }
  | {
      type: "delete_task";
      taskId: string;
      title: string;
    };

export type AiProvider = "gemini" | "workers-ai" | "openai" | "local";

export interface AiAssistantRequest {
  message: string;
  tasks: AiTaskSummary[];
  nowIso: string;
  timezoneOffsetMinutes: number;
  timeZone: string;
}

export interface AiAssistantResponse {
  reply: string;
  autoApply: boolean;
  actions: AiAction[];
  provider: AiProvider;
}
