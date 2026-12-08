import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AiAssistantDialog } from "@/components/quest/AiAssistantDialog";
import { parseCommandLocally } from "@/lib/ai-local-parser";
import type { AiTaskSummary } from "@/lib/ai-types";
import type { Task } from "@/lib/quest-store";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
    },
  },
}));

vi.mock("@/lib/ai-assistant.server", () => ({
  runAiAssistant: vi.fn(),
}));

describe("AI local parser (Bengali, Banglish & English)", () => {
  const sampleTasks: AiTaskSummary[] = [
    {
      id: "t-career",
      title: "Career Quest",
      intensity: 3,
      scheduledAt: null,
      done: false,
      timerMinutes: null,
    },
    {
      id: "t-pass",
      title: "Pass Save Info",
      intensity: 2,
      scheduledAt: null,
      done: false,
      timerMinutes: null,
    },
  ];

  it("parses Bengali meeting with time, hard intensity, and auto-assigns when 'অ্যাসাইন' is spoken", () => {
    const res = parseCommandLocally({
      message: "আজকে 12:00 টার সময় করিমের সাথে মিটিং আছে ইনটেনসিটি হার্ড অ্যাসাইন করে দাও",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z", // 10:00 AM +06:00
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });

    expect(res.autoApply).toBe(true);
    expect(res.actions).toHaveLength(1);
    const action = res.actions[0]!;
    expect(action.type).toBe("create_task");
    if (action.type === "create_task") {
      expect(action.intensity).toBe(3);
      expect(action.title).toBe("করিমের সাথে মিটিং");
      expect(action.scheduledAt).toBe("2026-12-08T06:00:00.000Z"); // 12:00 +06:00
    }
  });

  it("smartly infers intensity when omitted and waits for Assign if not explicitly committed", () => {
    const res = parseCommandLocally({
      message: "আগামীকাল বিকাল ৫টায় জব ইন্টারভিউ আছে",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });

    expect(res.autoApply).toBe(false);
    expect(res.actions[0]).toMatchObject({
      type: "create_task",
      intensity: 4, // inferred Intense for interview
      scheduledAt: "2026-12-09T11:00:00.000Z", // 17:00 +06:00
    });
  });

  it("matches Bengali transliterated task names ('ক্যারিয়ার কোয়েস্ট' / 'পাস সেভ ইনফো') for completion", () => {
    const careerRes = parseCommandLocally({
      message: "ক্যারিয়ার কোয়েস্ট হয়ে গেছে",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });
    expect(careerRes.autoApply).toBe(true);
    expect(careerRes.actions[0]).toEqual({
      type: "complete_task",
      taskId: "t-career",
      title: "Career Quest",
    });

    const passRes = parseCommandLocally({
      message: "পাস সেভ ইনফো টা কমপ্লিট",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });
    expect(passRes.autoApply).toBe(true);
    expect(passRes.actions[0]).toEqual({
      type: "complete_task",
      taskId: "t-pass",
      title: "Pass Save Info",
    });
  });

  it("handles English Miss Minutes commands for scheduling, completion, and greetings", () => {
    const createRes = parseCommandLocally({
      message: "Hey Miss Minutes, meeting with Alex on Dec 12 at 3pm hard — assign",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });
    expect(createRes.autoApply).toBe(true);
    expect(createRes.reply).toContain("Assigned");
    expect(createRes.actions[0]).toMatchObject({
      type: "create_task",
      title: "meeting with Alex",
      intensity: 3,
      scheduledAt: "2026-12-12T09:00:00.000Z", // 15:00 +06:00
    });

    const doneRes = parseCommandLocally({
      message: "Miss Minutes, Career Quest is done",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });
    expect(doneRes.autoApply).toBe(true);
    expect(doneRes.actions[0]).toEqual({
      type: "complete_task",
      taskId: "t-career",
      title: "Career Quest",
    });

    const greetEn = parseCommandLocally({
      message: "Hey Miss Minutes",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });
    expect(greetEn.actions).toHaveLength(0);
    expect(greetEn.reply).toContain("Miss Minutes");

    const greetBn = parseCommandLocally({
      message: "হ্যালো মিস মিনিটস",
      tasks: sampleTasks,
      nowIso: "2026-12-08T04:00:00.000Z",
      timezoneOffsetMinutes: -360,
      timeZone: "Asia/Dhaka",
    });
    expect(greetBn.actions).toHaveLength(0);
    expect(greetBn.reply).toContain("Miss Minutes");
  });
});

describe("AiAssistantDialog UI", () => {
  const existingTasks: Task[] = [
    {
      id: "t-career",
      title: "Career Quest",
      scheduledAt: null,
      intensity: 3,
      xp: 35,
      done: false,
      completedAt: null,
      createdAt: 1000,
      timerMinutes: null,
      timerEndsAt: null,
      alarmFired: false,
      reminderFired: false,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("previews draft task then assigns when user submits 'অ্যাসাইন'", async () => {
    const onAddTask = vi.fn().mockImplementation((input) => ({
      ...existingTasks[0]!,
      id: "new-1",
      title: input.title,
      intensity: input.intensity,
      scheduledAt: input.scheduledAt,
    }));

    render(
      <AiAssistantDialog
        open
        onOpenChange={vi.fn()}
        tasks={existingTasks}
        onAddTask={onAddTask}
        onToggleTask={vi.fn()}
        onStartTimer={vi.fn()}
        onDeleteTask={vi.fn()}
      />,
    );

    expect(screen.getByText("Miss Minutes")).toBeInTheDocument();

    const textarea = screen.getByLabelText("AI prompt");
    fireEvent.change(textarea, { target: { value: "আগামীকাল ১২টায় মিটিং হার্ড" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /assign to timely/i })).toBeInTheDocument();
    });
    expect(onAddTask).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: "অ্যাসাইন" } });
    fireEvent.click(screen.getByRole("button", { name: /^assign$/i }));

    await waitFor(() => {
      expect(onAddTask).toHaveBeenCalledTimes(1);
    });
    expect(onAddTask.mock.calls[0]?.[0]).toMatchObject({
      intensity: 3,
    });
  });

  it("completes matched existing task when user says 'ক্যারিয়ার কোয়েস্ট হয়ে গেছে'", async () => {
    const onToggleTask = vi.fn();

    render(
      <AiAssistantDialog
        open
        onOpenChange={vi.fn()}
        tasks={existingTasks}
        onAddTask={vi.fn()}
        onToggleTask={onToggleTask}
        onStartTimer={vi.fn()}
        onDeleteTask={vi.fn()}
      />,
    );

    expect(screen.getByText("Miss Minutes")).toBeInTheDocument();

    const textarea = screen.getByLabelText("AI prompt");
    fireEvent.change(textarea, { target: { value: "ক্যারিয়ার কোয়েস্ট হয়ে গেছে" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));

    await waitFor(() => {
      expect(onToggleTask).toHaveBeenCalledWith("t-career");
    });
  });
});
