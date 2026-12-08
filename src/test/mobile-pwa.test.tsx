import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddTaskForm } from "@/components/quest/AddTaskForm";
import { RankUpModal } from "@/components/quest/RankUpModal";
import { TaskCard } from "@/components/quest/TaskCard";
import { getRank } from "@/lib/game";
import { showNotification } from "@/lib/notifications";
import { useNow, type Task } from "@/lib/quest-store";

function NowProbe() {
  const now = useNow(60_000);
  return <span data-testid="now">{now}</span>;
}

describe("Mobile PWA helpers & UI", () => {
  const originalNotification = window.Notification;
  const originalServiceWorker = navigator.serviceWorker;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      writable: true,
      value: originalServiceWorker,
    });
    vi.useRealTimers();
  });

  it("prioritizes ServiceWorkerRegistration.showNotification over window.Notification", async () => {
    const swShow = vi.fn().mockResolvedValue(undefined);
    const pageNotification = vi.fn();

    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: Object.assign(pageNotification, { permission: "granted" as NotificationPermission }),
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: vi.fn().mockResolvedValue({
          active: {},
          showNotification: swShow,
        }),
      },
    });

    const ok = await showNotification("⏰ Time's up", { body: "Run 5k" });

    expect(ok).toBe(true);
    expect(swShow).toHaveBeenCalledWith(
      "⏰ Time's up",
      expect.objectContaining({ body: "Run 5k", icon: "/icon-192.png" }),
    );
    expect(pageNotification).not.toHaveBeenCalled();
  });

  it("falls back to window.Notification when serviceWorker is unavailable", async () => {
    const pageNotification = vi.fn();

    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: Object.assign(pageNotification, { permission: "granted" as NotificationPermission }),
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });

    const ok = await showNotification("⏰ It's time", { body: "Stretch" });

    expect(ok).toBe(true);
    expect(pageNotification).toHaveBeenCalledWith(
      "⏰ It's time",
      expect.objectContaining({ body: "Stretch" }),
    );
  });

  it("catches up useNow immediately on visibilitychange and focus", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T10:00:00.000Z"));
    render(<NowProbe />);
    const initial = Number(screen.getByTestId("now").textContent);

    vi.setSystemTime(new Date("2026-12-08T10:05:00.000Z"));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const afterVis = Number(screen.getByTestId("now").textContent);
    expect(afterVis).toBe(initial + 5 * 60_000);

    vi.setSystemTime(new Date("2026-12-08T10:07:00.000Z"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(Number(screen.getByTestId("now").textContent)).toBe(initial + 7 * 60_000);
  });

  it("uses >= 16px custom timer input on mobile and responsive Date/Time layout", () => {
    render(<AddTaskForm onAdd={vi.fn()} />);

    const customTimer = screen.getByLabelText("Custom timer minutes");
    expect(customTimer).toHaveClass("text-base", "md:text-sm");
    expect(customTimer).not.toHaveClass("text-xs");

    const dateInput = screen.getByLabelText("Date");
    const timeInput = screen.getByLabelText("Time");
    expect(dateInput).toHaveClass("min-w-0", "w-full");
    expect(timeInput).toHaveClass("min-w-0", "w-full");
  });

  it("renders touch-friendly hit areas and always-visible delete on TaskCard", () => {
    const task: Task = {
      id: "t1",
      title: "Morning sprint",
      scheduledAt: null,
      intensity: 2,
      xp: 20,
      done: false,
      completedAt: null,
      createdAt: 1000,
      timerMinutes: 5,
      timerEndsAt: 61_000,
      alarmFired: false,
      reminderFired: false,
    };
    render(
      <ul>
        <TaskCard
          task={task}
          now={1000}
          onToggle={vi.fn()}
          onDelete={vi.fn()}
          onStartTimer={vi.fn()}
          onCancelTimer={vi.fn()}
        />
      </ul>,
    );

    expect(screen.getByRole("button", { name: "Mark as done" })).toHaveClass("size-11");
    expect(screen.getByRole("button", { name: "Cancel timer" })).toHaveClass("size-10");
    const del = screen.getByRole("button", { name: "Delete task" });
    expect(del).toHaveClass("size-11", "opacity-100");
  });

  it("prevents horizontal burst overflow on RankUpModal", () => {
    render(<RankUpModal rank={getRank(1)} onClose={vi.fn()} />);
    expect(screen.getByRole("dialog")).toHaveClass("overflow-hidden");
  });
});
