"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage } from "@/lib/auth-messages";
import { useRealtimeAuthLifecycle } from "@/hooks/use-realtime-auth-lifecycle";
import { clearPushBeforeAuthenticationChange } from "@/lib/push/client/auth-cleanup";
import { accountEntryPath, accountReturnDestination, type AccountReturnToken } from "../../../shared/auth-return";

const field = "mt-1 block min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60";
const networkError = "We could not reach TutorSeekers. Check your connection and try again.";

type AccountFormProps = {
  googleEnabled: boolean;
  initialRegister: boolean;
  errorCode?: string;
  returnTo?: AccountReturnToken;
};

export function AccountForm({ googleEnabled, initialRegister, errorCode, returnTo }: AccountFormProps) {
  const realtime = useRealtimeAuthLifecycle();
  const router = useRouter();
  const register = initialRegister;
  const [modePending, startModeTransition] = useTransition();
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState<"email" | "google" | null>(null);
  const [error, setError] = useState(authErrorMessage(errorCode));
  const busy = pending !== null || modePending;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submittedEmail = email.trim();
    const password = String(form.get("password"));
    setPending("email");
    setError("");
    realtime.suspendForSignOut();
    try {
      await clearPushBeforeAuthenticationChange();
      const registration = { email: submittedEmail, password, name: String(form.get("name")).trim() };
      const result = register
        ? await authClient.signUp.email(registration)
        : await authClient.signIn.email({ email: submittedEmail, password });
      if (result.error) {
        await realtime.recoverAfterSignOutFailure().catch(() => undefined);
        setError(authErrorMessage(result.error.code || "unknown", "We could not complete your request. Check your details and try again."));
      } else {
        realtime.notifyAuthenticationChanged();
        // Start a fresh authenticated document instead of restoring a cached redirect.
        window.location.replace(accountReturnDestination(returnTo));
      }
    } catch {
      await realtime.recoverAfterSignOutFailure().catch(() => undefined);
      setError(networkError);
    } finally {
      setPending(null);
    }
  }

  async function continueWithGoogle() {
    setPending("google");
    setError("");
    realtime.suspendForSignOut();
    try {
      await clearPushBeforeAuthenticationChange();
      const result = await authClient.signIn.social({
        provider: "google",
        callbackURL: accountReturnDestination(returnTo),
        errorCallbackURL: accountEntryPath(register, returnTo),
      });
      if (result.error || !result.data?.url) {
        await realtime.recoverAfterSignOutFailure().catch(() => undefined);
        setError(authErrorMessage(result.error?.code || "unknown"));
        setPending(null);
      } else {
        realtime.notifyAuthenticationChanged();
      }
    } catch {
      await realtime.recoverAfterSignOutFailure().catch(() => undefined);
      setError(networkError);
      setPending(null);
    }
  }

  function changeMode() {
    setError("");
    startModeTransition(() => {
      router.replace(accountEntryPath(!register, returnTo), { scroll: false });
    });
  }

  return (
    <>
      <div className="space-y-2">
        <h1 className="text-3xl font-semibold">{register ? "Create an account" : "Sign in"}</h1>
        <p className="text-sm text-muted-foreground">
          {register
            ? googleEnabled ? "Create your account with Google or email and password." : "Create your account with your name, email and password."
            : "Welcome back to TutorSeekers."}
        </p>
      </div>
      {error && <p id="account-error" role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {googleEnabled && (
        <div className="space-y-4">
          <Button type="button" variant="outline" className="min-h-11 w-full border-ink-navy" disabled={busy}
            onClick={continueWithGoogle} aria-busy={pending === "google"} aria-describedby="google-account-hint">
            {pending === "google" ? "Opening Google…" : "Continue with Google"}
          </Button>
          <p id="google-account-hint" className="text-center text-sm text-muted-foreground">
            {register
              ? "Google supplies your name and email. No password is needed."
              : "Continue with Google to sign in or create your account."}
          </p>
          <div className="flex items-center gap-3 text-sm text-muted-foreground"><span className="h-px flex-1 bg-border" />or use email<span className="h-px flex-1 bg-border" /></div>
        </div>
      )}
      <form id="account-form" key={String(register)} onSubmit={submit} className="space-y-4" aria-busy={pending === "email"}>
        <fieldset disabled={busy} className="space-y-4">
          <legend className="sr-only">{register ? "Register with email" : "Sign in with email"}</legend>
          {register && <label className="block">Name<input name="name" autoComplete="name" required className={field} /></label>}
          <label className="block">Email<input name="email" type="email" autoComplete="email" required className={field}
            value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <label className="block">Password
            <input name="password" type="password" autoComplete={register ? "new-password" : "current-password"}
              minLength={register ? 8 : undefined} required className={field} />
          </label>
          <Button disabled={busy} className="min-h-11 w-full" type="submit">
            {pending === "email" ? "Please wait…" : register ? "Create account with email" : "Sign in with email"}
          </Button>
        </fieldset>
      </form>
      <Button type="button" variant="link" className="min-h-11 self-start whitespace-normal px-0 text-left" disabled={busy} aria-busy={modePending} onClick={changeMode}>
        {modePending ? "Opening account screen…" : register ? "Already have an account? Sign in" : "Create an account"}
      </Button>
    </>
  );
}

export function AccountActions({ googleEnabled, googleConnected, errorCode }: {
  googleEnabled: boolean;
  googleConnected: boolean;
  errorCode?: string;
}) {
  const realtime = useRealtimeAuthLifecycle();
  const [pending, setPending] = useState<"google" | "signout" | null>(null);
  const [error, setError] = useState(authErrorMessage(errorCode));

  async function connectGoogle() {
    setPending("google");
    setError("");
    try {
      const result = await authClient.linkSocial({ provider: "google", callbackURL: "/account", errorCallbackURL: "/account" });
      if (result.error || !result.data?.url) {
        setError(authErrorMessage(result.error?.code || "unable_to_link_account"));
        setPending(null);
      }
    } catch {
      setError(networkError);
      setPending(null);
    }
  }

  async function signOut() {
    setPending("signout");
    setError("");
    realtime.suspendForSignOut();
    try {
      await clearPushBeforeAuthenticationChange();
      const result = await authClient.signOut();
      if (result.error) throw new Error();
      realtime.notifyAuthenticationChanged();
      window.location.replace("/account");
    } catch {
      await realtime.recoverAfterSignOutFailure().catch(() => undefined);
      setError("Sign-out failed. Please try again.");
      setPending(null);
    }
  }

  return (
    <div className="space-y-4">
      {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {googleEnabled && (
        <div className="space-y-2 rounded-lg border border-border p-4">
          {googleConnected ? <p role="status" className="font-medium">Google is connected</p> : (
            <>
              <Button type="button" className="min-h-11 w-full" disabled={pending !== null} aria-busy={pending === "google"} onClick={connectGoogle}>
                {pending === "google" ? "Opening Google…" : "Connect Google"}
              </Button>
              <p className="text-sm text-muted-foreground">Choose the Google account with the email address shown above.</p>
            </>
          )}
        </div>
      )}
      <Button type="button" className="min-h-11" variant="outline" disabled={pending !== null} aria-busy={pending === "signout"} onClick={signOut}>
        {pending === "signout" ? "Signing out…" : "Sign out"}
      </Button>
    </div>
  );
}
