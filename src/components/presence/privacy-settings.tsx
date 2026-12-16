"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePresencePreference } from "./presence-provider";
import { useRealtimeAuthLifecycle } from "../realtime/realtime-bindings";
import { MessagingClientError, isAbort } from "../../lib/messaging/client/errors";
import { Button } from "../ui/button";

export function PrivacySettings({ accountUserId }: { accountUserId: string }) {
  const { controller, value, verified } = usePresencePreference();
  const auth = useRealtimeAuthLifecycle();
  const [operation, setOperation] = useState<"load" | "save" | null>(null);
  const busy = operation !== null;
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  const expectedAccount = !!controller?.matchesUser(accountUserId);
  const load = useCallback(async () => {
    if (!controller?.api || !controller.matchesUser(accountUserId) || request.current) return;
    const abort = new AbortController(); request.current = abort;
    const revision = controller.getPreferenceRevision(); setOperation("load"); setError("");
    try { const result = await controller.api.get(abort.signal); if (request.current === abort && !abort.signal.aborted && controller.confirmHttpPreference(result, revision)) controller.pauseSharing(false); }
    catch (failure) {
      if (request.current !== abort || isAbort(failure)) return;
      setError("We couldn’t load your privacy setting. Try again.");
      if (failure instanceof MessagingClientError && (failure.status === 401 || failure.status === 403 || failure.status === 404)) { controller.clearPreference(); if (failure.status === 401) auth.notifyAuthenticationChanged(); }
    } finally { if (request.current === abort) { request.current = null; setOperation(null); } }
  }, [controller, accountUserId, auth]);
  useEffect(() => { void load(); return () => { request.current?.abort(); request.current = null; }; }, [load]);
  const save = async (next: boolean) => {
    const current = controller?.getPreference();
    if (!controller?.api || !controller.matchesUser(accountUserId) || !current || request.current) return;
    const abort = new AbortController(); request.current = abort;
    const revision = controller.getPreferenceRevision(); setOperation("save"); setError(""); setMessage("");
    if (!next) controller.pauseSharing(true);
    try {
      const result = await controller.api.save(next, current.version, abort.signal);
      if (request.current !== abort || abort.signal.aborted) return;
      const applied = controller.confirmHttpPreference(result, revision);
      controller.pauseSharing(false);
      const saved = controller.getPreference();
      if (applied || saved?.version === result.version && saved.eligible === result.eligible && saved.shareOnlinePresence === result.shareOnlinePresence) setMessage("Privacy setting saved.");
      else setError("Your privacy setting changed in another window. Check it and try again.");
    } catch (failure) {
      if (request.current !== abort || isAbort(failure)) return;
      if (failure instanceof MessagingClientError && (failure.status === 409 || failure.status === 403)) {
        const at = controller.getPreferenceRevision();
        try { const fresh = await controller.api.get(abort.signal); if (request.current === abort && !abort.signal.aborted) controller.confirmHttpPreference(fresh, at); } catch { /* The explicit error retains the last confirmed preference. */ }
        if (request.current === abort && !abort.signal.aborted) setError("Your privacy setting changed. Check it and try again.");
      } else if (failure instanceof MessagingClientError && failure.status === 401) { controller.clearPreference(); auth.notifyAuthenticationChanged(); setError("We couldn’t save your privacy setting. Check your account and try again."); }
      else setError(failure instanceof MessagingClientError && failure.status === 429 ? "Please wait before trying to save your privacy setting again." : "We couldn’t save your privacy setting. Try again.");
    } finally { if (request.current === abort) { request.current = null; setOperation(null); } }
  };
  return <section aria-labelledby="privacy-heading" className="space-y-3 border-t border-border pt-5">
    <h2 id="privacy-heading" className="text-xl font-semibold">Privacy</h2>
    {!expectedAccount || !value ? <p role="status" className="text-sm text-muted-foreground">{busy || !error ? "Loading privacy setting…" : "Privacy setting unavailable."}</p> : <>
      <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium"><span>Show when I’m online</span><input type="checkbox" checked={value.shareOnlinePresence} disabled={busy || !verified || !value.eligible} onChange={(event) => void save(event.target.checked)} aria-describedby="presence-privacy-help presence-privacy-state" className="size-5 shrink-0 accent-ink-navy focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring" /></label>
      <p id="presence-privacy-help" className="text-sm leading-relaxed text-muted-foreground">Let people you can message see when you’re online or away. Your last active time is never shown.</p>
      <p id="presence-privacy-state" className="text-sm text-muted-foreground">{!verified ? "Refresh this setting to confirm availability." : !value.eligible ? "Online presence sharing is only available to eligible adult accounts." : value.shareOnlinePresence ? "Presence sharing is enabled." : "Presence sharing is disabled."}</p>
    </>}
    {busy && <p role="status" className="text-sm text-muted-foreground">{operation === "save" ? "Saving privacy setting…" : "Loading privacy setting…"}</p>}
    {!busy && message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
    {error && <div role="alert" className="space-y-2 text-sm text-destructive"><p>{error}</p><Button type="button" variant="outline" disabled={busy} onClick={() => void load()} className="min-h-11">Refresh privacy setting</Button></div>}
    {!error && value && !verified && <Button type="button" variant="outline" disabled={busy} onClick={() => void load()} className="min-h-11">Refresh privacy setting</Button>}
  </section>;
}
