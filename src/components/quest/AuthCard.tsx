import { useEffect, useState, type FormEvent } from "react";
import { ListChecks } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { resetPassword, signIn, signUp, updatePassword } from "@/lib/quest-store";

type AuthMode = "in" | "up" | "reset";

interface AuthCardProps {
  initialError?: string | null;
  recoveryMode?: boolean;
  onRecovered?: () => void;
}

export function AuthCard({
  initialError = null,
  recoveryMode = false,
  onRecovered,
}: AuthCardProps) {
  const [mode, setMode] = useState<AuthMode>("in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(() =>
    initialError ? { text: initialError, error: true } : null,
  );

  useEffect(() => {
    if (initialError) setMsg({ text: initialError, error: true });
  }, [initialError]);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setMsg(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    if (recoveryMode) {
      const err = await updatePassword(password);
      if (err) setMsg({ text: err, error: true });
      else {
        setPassword("");
        onRecovered?.();
      }
    } else if (mode === "in") {
      const err = await signIn(email.trim(), password);
      if (err) setMsg({ text: err, error: true });
    } else if (mode === "up") {
      const res = await signUp(email.trim(), password);
      if (res.error) setMsg({ text: res.error, error: true });
      else if (res.needsConfirm)
        setMsg({ text: "Check your email to confirm your account, then sign in.", error: false });
    } else {
      const err = await resetPassword(email.trim());
      if (err) setMsg({ text: err, error: true });
      else setMsg({ text: "Password reset link sent. Check your email.", error: false });
    }
    setBusy(false);
  };

  const subtitle = recoveryMode
    ? "Set a new password for your account"
    : mode === "reset"
      ? "Enter your email to receive a password reset link"
      : "Sign in to save your quests and XP";

  const buttonLabel = recoveryMode
    ? "Update password"
    : mode === "in"
      ? "Sign in"
      : mode === "up"
        ? "Create account"
        : "Send reset link";

  return (
    <div className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-5 animate-fade-up">
      <div className="mb-6 flex items-center gap-3">
        <div className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-glow">
          <ListChecks className="size-5" />
        </div>
        <div>
          <h1 className="font-display text-xl font-bold">Questlog</h1>
          <p className="text-xs text-muted-foreground">{subtitle}</p>
        </div>
      </div>
      <form onSubmit={submit} className="space-y-4 rounded-2xl bg-card p-5">
        {!recoveryMode && (
          <div className="space-y-1.5">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-11 rounded-xl bg-surface"
            />
          </div>
        )}
        {(recoveryMode || mode !== "reset") && (
          <div className="space-y-1.5">
            <Label htmlFor="password">{recoveryMode ? "New password" : "Password"}</Label>
            <Input
              id="password"
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-11 rounded-xl bg-surface"
            />
          </div>
        )}
        {msg && (
          <p className={msg.error ? "text-sm text-destructive" : "text-sm text-success"}>
            {msg.text}
          </p>
        )}
        <Button type="submit" variant="hero" size="lg" className="h-11 w-full" disabled={busy}>
          {buttonLabel}
        </Button>
        {!recoveryMode && (
          <div className="flex flex-col gap-1.5 pt-1">
            {mode === "in" && (
              <button
                type="button"
                onClick={() => switchMode("reset")}
                className="w-full text-center text-xs text-muted-foreground hover:text-foreground"
              >
                Forgot password?
              </button>
            )}
            <button
              type="button"
              onClick={() => switchMode(mode === "in" ? "up" : "in")}
              className="w-full text-center text-xs text-muted-foreground hover:text-foreground"
            >
              {mode === "in" ? "New here? Create an account" : "Already have an account? Sign in"}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
