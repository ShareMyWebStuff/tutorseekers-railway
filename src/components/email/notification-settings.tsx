"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { EmailNotificationPreference } from "../../../shared/email-notifications";
import { createEmailPreferenceClient } from "../../lib/email-notifications/client";
import { MessagingClientError, isAbort } from "../../lib/messaging/client/errors";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { Button } from "../ui/button";

type State = { owner: string; value: EmailNotificationPreference | null; operation: "load" | "save" | null; suspended: boolean; error: string; message: string };
const empty = (owner: string): State => ({ owner, value: null, operation: null, suspended: false, error: "", message: "" });

export function EmailNotificationSettings({ accountUserId, accountSessionId }: { accountUserId: string; accountSessionId: string }) {
  return <EmailNotificationSettingsOwner key={JSON.stringify([accountUserId, accountSessionId])} accountUserId={accountUserId} accountSessionId={accountSessionId} />;
}

function EmailNotificationSettingsOwner({ accountUserId, accountSessionId }: { accountUserId: string; accountSessionId: string }) {
  const owner = JSON.stringify([accountUserId, accountSessionId]);
  const api = useMemo(() => createEmailPreferenceClient({ userId: accountUserId, sessionId: accountSessionId }), [accountUserId, accountSessionId]);
  const [state, setState] = useState<State>(() => empty(owner));
  const currentOwner = useRef(owner), suspended = useRef(false), request = useRef<AbortController | null>(null);
  const confirmed = useRef<EmailNotificationPreference | null>(null);
  const active = useRef(false);
  useLayoutEffect(() => {
    currentOwner.current = owner; active.current = true; suspended.current = false; confirmed.current = null;
    return () => { active.current = false; request.current?.abort(); request.current = null; confirmed.current = null; };
  }, [owner]);
  const patch = useCallback((change: Partial<Omit<State, "owner">>) => { if (active.current && currentOwner.current === owner) setState((value) => ({ ...(value.owner === owner ? value : empty(owner)), ...change, owner })); }, [owner]);
  const load = useCallback(async () => {
    if (!active.current || currentOwner.current !== owner || suspended.current || request.current) return;
    const abort = new AbortController(); request.current = abort;
    patch({ operation: "load", error: "", message: "" });
    try {
      const value = await api.get(abort.signal);
      if (request.current !== abort || abort.signal.aborted || currentOwner.current !== owner) return;
      if (confirmed.current && BigInt(value.version) < BigInt(confirmed.current.version)) { patch({ error: "Your email notification setting changed. Refresh and try again." }); return; }
      confirmed.current = value; patch({ value });
    } catch (failure) {
      if (request.current !== abort || isAbort(failure)) return;
      if (failure instanceof MessagingClientError && failure.status === 401) { confirmed.current = null; patch({ value: null }); }
      patch({ error: failure instanceof MessagingClientError && failure.status === 401 ? "Please sign in to manage email notifications." : "We couldn’t load your email notification setting. Try again." });
    } finally { if (request.current === abort) { request.current = null; patch({ operation: null }); } }
  }, [api, owner, patch]);
  useEffect(() => {
    void load();
    const fresh = () => { if (document.visibilityState === "visible" && navigator.onLine) void load(); };
    const unsubscribe = subscribeLocalAuthInvalidation((action) => {
      if (action === "suspend") { suspended.current = true; request.current?.abort(); request.current = null; confirmed.current = null; patch({ value: null, operation: null, suspended: true, error: "", message: "" }); }
      else { suspended.current = false; patch({ suspended: false }); void load(); }
    });
    window.addEventListener("focus", fresh); window.addEventListener("online", fresh); document.addEventListener("visibilitychange", fresh);
    return () => { unsubscribe(); window.removeEventListener("focus", fresh); window.removeEventListener("online", fresh); document.removeEventListener("visibilitychange", fresh); request.current?.abort(); request.current = null; };
  }, [load, patch]);
  const save = async (enabled: boolean) => {
    const before = confirmed.current;
    if (!before || request.current || suspended.current || currentOwner.current !== owner || !active.current) return;
    const abort = new AbortController(); request.current = abort;
    patch({ operation: "save", error: "", message: "" });
    try {
      const value = await api.update({ emailNotificationsEnabled: enabled, version: before.version }, abort.signal);
      if (request.current !== abort || abort.signal.aborted || currentOwner.current !== owner) return;
      if (BigInt(value.version) < BigInt(before.version)) { patch({ error: "Your email notification setting changed. Refresh and try again." }); return; }
      confirmed.current = value; patch({ value, message: "Email notification setting saved." });
    } catch (failure) {
      if (request.current !== abort || isAbort(failure)) return;
      if (failure instanceof MessagingClientError && failure.status === 401) { confirmed.current = null; patch({ value: null }); }
      patch({ error: failure instanceof MessagingClientError && [403, 409].includes(failure.status) ? "Your email notification setting changed. Refresh and try again." : failure instanceof MessagingClientError && failure.status === 429 ? "Please wait before saving your email notification setting again." : "We couldn’t save your email notification setting. Try again." });
    } finally { if (request.current === abort) { request.current = null; patch({ operation: null }); } }
  };
  const shown = state.owner === owner ? state : empty(owner), value = shown.value;
  const busy = shown.operation !== null;
  const canEnable = !!value && value.configured && value.eligible && value.emailVerified;
  const delay = value?.delayMinutes ?? 15;
  return <section aria-labelledby="email-notifications-heading" aria-busy={busy} className="space-y-3 border-t border-border pt-4">
    <h3 id="email-notifications-heading" className="text-base font-semibold">Email notifications</h3>
    <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium"><span>Email notifications</span><input type="checkbox" role="switch" checked={value?.emailNotificationsEnabled ?? false} disabled={shown.suspended || busy || !value || !value.emailNotificationsEnabled && !canEnable} onChange={(event) => void save(event.target.checked)} aria-describedby="email-notifications-help email-notifications-privacy email-notifications-state" className="size-5 shrink-0 accent-ink-navy focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring" /></label>
    <p id="email-notifications-help" className="text-sm leading-relaxed text-muted-foreground">Receive an email when you have messages that you haven&apos;t read after {delay} {delay === 1 ? "minute" : "minutes"}.</p>
    <p id="email-notifications-privacy" className="text-sm leading-relaxed text-muted-foreground">Emails won’t show message contents or who sent them. This setting is separate from browser notifications and read receipts.</p>
    <p id="email-notifications-state" className="text-sm leading-relaxed text-muted-foreground">{shown.suspended ? "Email notification settings are not available yet." : !value ? busy ? "Loading email notification setting…" : "Email notification setting unavailable." : !value.eligible ? "Email notifications are only available to eligible adult accounts." : !value.emailVerified ? "Your email address must be verified before you can receive message notifications." : !value.configured ? "Email notifications are not available right now." : value.emailNotificationsEnabled ? "Email notifications are enabled for your account." : "Email notifications are disabled for your account."}</p>
    {busy && shown.operation === "save" && <p role="status" className="text-sm text-muted-foreground">Saving email notification setting…</p>}
    {!busy && shown.message && <p role="status" className="text-sm text-muted-foreground">{shown.message}</p>}
    {shown.error && <div role="alert" className="space-y-2 text-sm text-destructive"><p>{shown.error}</p><Button type="button" variant="outline" className="min-h-11 h-auto whitespace-normal" disabled={busy || shown.suspended} onClick={() => void load()}>Refresh email notification settings</Button></div>}
  </section>;
}
