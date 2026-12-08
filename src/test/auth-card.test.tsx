import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthCard } from "@/components/quest/AuthCard";
import * as questStore from "@/lib/quest-store";
import { parseAuthCallbackError } from "@/lib/quest-store";

vi.mock("@/lib/quest-store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/quest-store")>("@/lib/quest-store");
  return {
    ...actual,
    signIn: vi.fn(),
    signUp: vi.fn(),
    resetPassword: vi.fn(),
    updatePassword: vi.fn(),
  };
});

describe("parseAuthCallbackError", () => {
  it("extracts error_description from Supabase hash fragment", () => {
    expect(
      parseAuthCallbackError(
        "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired",
        "",
      ),
    ).toBe("Email link is invalid or has expired");
  });

  it("returns null when no error parameters exist", () => {
    expect(parseAuthCallbackError("#access_token=abc&type=recovery", "")).toBeNull();
  });
});

describe("AuthCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("displays initial session error when provided", () => {
    render(<AuthCard initialError="Session check timed out" />);
    expect(screen.getByText("Session check timed out")).toBeInTheDocument();
  });

  it("supports forgot password reset request", async () => {
    vi.mocked(questStore.resetPassword).mockResolvedValueOnce(null);
    render(<AuthCard />);

    fireEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "  user@example.com  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));

    await waitFor(() => {
      expect(questStore.resetPassword).toHaveBeenCalledWith("user@example.com");
      expect(screen.getByText("Password reset link sent. Check your email.")).toBeInTheDocument();
    });
  });

  it("supports password update in recovery mode", async () => {
    const onRecovered = vi.fn();
    vi.mocked(questStore.updatePassword).mockResolvedValueOnce(null);
    render(<AuthCard recoveryMode onRecovered={onRecovered} />);

    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "newpass123" } });
    fireEvent.click(screen.getByRole("button", { name: "Update password" }));

    await waitFor(() => {
      expect(questStore.updatePassword).toHaveBeenCalledWith("newpass123");
      expect(onRecovered).toHaveBeenCalledTimes(1);
    });
  });

  it("renders Timely branding, main landmark, autoComplete, and 44px secondary actions", () => {
    render(<AuthCard />);

    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Timely" })).toBeInTheDocument();
    expect(screen.getByAltText("Timely logo")).toHaveAttribute("src", "/logo.png");
    expect(screen.getByLabelText("Email")).toHaveAttribute("autocomplete", "email");
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "current-password");
    expect(screen.getByRole("button", { name: "Forgot password?" })).toHaveClass("min-h-11");
    expect(screen.getByRole("button", { name: "New here? Create an account" })).toHaveClass(
      "min-h-11",
    );

    fireEvent.click(screen.getByRole("button", { name: "New here? Create an account" }));
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "new-password");
  });
});
