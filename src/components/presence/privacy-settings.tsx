"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePresencePreference } from "./presence-provider";
import { useRealtimeAuthLifecycle, useRealtimeEvent } from "../realtime/realtime-bindings";
import { MessagingClientError, isAbort } from "../../lib/messaging/client/errors";
import { isReceiptPreference } from "../../../shared/realtime/receipt-events";
import type { AccountPrivacy, AccountPrivacyV2 } from "../../../shared/account-privacy";
import { Button } from "../ui/button";

type ReadSetting = { value: boolean; version: string; eligible: boolean };
export function PrivacySettings({ accountUserId }: { accountUserId: string }) {
  const { controller, value, verified } = usePresencePreference();
  const auth = useRealtimeAuthLifecycle();
  const [operation, setOperation] = useState<"load" | "save" | null>(null);
  const [readSetting, setReadSetting] = useState<ReadSetting | null>(null);
  const readCurrent = useRef<ReadSetting | null>(null);
  const readRevision = useRef(0);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  const busy = operation !== null;
  const expectedAccount = !!controller?.matchesUser(accountUserId);
  const confirmRead = useCallback((next: ReadSetting | null) => { readCurrent.current = next; setReadSetting(next); }, []);
  const confirm = useCallback((result: AccountPrivacy | AccountPrivacyV2, presenceAt: number, readAt: number) => {
    if (!controller?.matchesUser(accountUserId)) return false;
    if (readCurrent.current && (BigInt(result.version) < BigInt(readCurrent.current.version) || readRevision.current !== readAt && result.eligible !== readCurrent.current.eligible)) return false;
    const presence = { eligible: result.eligible, shareOnlinePresence: result.shareOnlinePresence, version: result.version };
    const applied = controller.confirmHttpPreference(presence, presenceAt);
    const saved = controller.getPreference();
    if (!applied && (!saved || saved.version !== result.version || saved.eligible !== result.eligible || saved.shareOnlinePresence !== result.shareOnlinePresence)) return false;
    if (readRevision.current === readAt) {
      if ("sendReadReceipts" in result && (!readCurrent.current || BigInt(result.version) >= BigInt(readCurrent.current.version))) confirmRead({ value: result.sendReadReceipts, version: result.version, eligible: result.eligible });
      else if (!("sendReadReceipts" in result)) confirmRead(null);
    }
    return !("sendReadReceipts" in result) || readCurrent.current?.value === result.sendReadReceipts && readCurrent.current.version === result.version;
  }, [controller, accountUserId, confirmRead]);
  const load = useCallback(async () => {
    if (!controller?.api || !controller.matchesUser(accountUserId) || request.current) return;
    const abort = new AbortController(); request.current = abort;
    const presenceAt = controller.getPreferenceRevision(), readAt = readRevision.current;
    setOperation("load"); setError("");
    try { const result = await controller.api.getV2(abort.signal); if (request.current === abort && !abort.signal.aborted && confirm(result, presenceAt, readAt)) controller.pauseSharing(false); }
    catch (failure) {
      if (request.current !== abort || isAbort(failure)) return;
      setError("We couldn’t load your privacy setting. Try again.");
      if (failure instanceof MessagingClientError && [401, 403, 404].includes(failure.status)) { controller.clearPreference(); confirmRead(null); if (failure.status === 401) auth.notifyAuthenticationChanged(); }
    } finally { if (request.current === abort) { request.current = null; setOperation(null); } }
  }, [controller, accountUserId, auth, confirm, confirmRead]);
  useEffect(() => { void load(); return () => { request.current?.abort(); request.current = null; }; }, [load]);
  useRealtimeEvent("receipts:preference", (payload) => {
    if (!controller?.matchesUser(accountUserId) || !isReceiptPreference(payload)) return;
    const latest = readCurrent.current;
    if (latest && BigInt(payload.preferenceVersion) < BigInt(latest.version) || controller.getPreference() && BigInt(payload.preferenceVersion) < BigInt(controller.getPreference()!.version)) return;
    readRevision.current++; confirmRead({ value: payload.sendReadReceipts, version: payload.preferenceVersion, eligible: payload.eligible });
  });
  const save = async (field: "shareOnlinePresence" | "sendReadReceipts", next: boolean) => {
    const current = controller?.getPreference();
    if (!controller?.api || !controller.matchesUser(accountUserId) || !current || request.current || field === "sendReadReceipts" && !readCurrent.current) return;
    const abort = new AbortController(); request.current = abort;
    const presenceAt = controller.getPreferenceRevision(), readAt = readRevision.current;
    const version = readCurrent.current && BigInt(readCurrent.current.version) > BigInt(current.version) ? readCurrent.current.version : current.version;
    setOperation("save"); setError(""); setMessage("");
    if (field === "shareOnlinePresence" && !next) controller.pauseSharing(true);
    try {
      const result = await controller.api.saveV2({ [field]: next, version }, abort.signal);
      if (request.current !== abort || abort.signal.aborted) return;
      const applied = confirm(result, presenceAt, readAt);
      if (field === "shareOnlinePresence") controller.pauseSharing(false);
      if (applied) setMessage("Privacy setting saved.");
      else setError("Your privacy setting changed in another window. Check it and try again.");
    } catch (failure) {
      if (request.current !== abort || isAbort(failure)) return;
      if (failure instanceof MessagingClientError && (failure.status === 409 || failure.status === 403)) {
        const freshPresence = controller.getPreferenceRevision(), freshRead = readRevision.current;
        try { const fresh = await controller.api.getV2(abort.signal); if (request.current === abort && !abort.signal.aborted) confirm(fresh, freshPresence, freshRead); } catch { /* Preserve the last confirmed values and require an explicit retry. */ }
        if (request.current === abort && !abort.signal.aborted) setError("Your privacy setting changed. Check it and try again.");
      } else if (failure instanceof MessagingClientError && failure.status === 401) { controller.clearPreference(); confirmRead(null); auth.notifyAuthenticationChanged(); setError("We couldn’t save your privacy setting. Check your account and try again."); }
      else setError(failure instanceof MessagingClientError && failure.status === 429 ? "Please wait before trying to save your privacy setting again." : "We couldn’t save your privacy setting. Try again.");
    } finally { if (request.current === abort) { request.current = null; setOperation(null); } }
  };
  const controlClass = "size-5 shrink-0 accent-ink-navy focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring";
  return <section aria-labelledby="privacy-heading" className="space-y-3 border-t border-border pt-5">
    <h2 id="privacy-heading" className="text-xl font-semibold">Privacy</h2>
    {!expectedAccount || !value ? <p role="status" className="text-sm text-muted-foreground">{busy || !error ? "Loading privacy setting…" : "Privacy setting unavailable."}</p> : <>
      <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium"><span>Show when I’m online</span><input type="checkbox" checked={value.shareOnlinePresence} disabled={busy || !verified || !value.eligible} onChange={(event) => void save("shareOnlinePresence", event.target.checked)} aria-describedby="presence-privacy-help presence-privacy-state" className={controlClass} /></label>
      <p id="presence-privacy-help" className="text-sm leading-relaxed text-muted-foreground">Let people you can message see when you’re online or away. Your last active time is never shown.</p>
      <p id="presence-privacy-state" className="text-sm text-muted-foreground">{!verified ? "Refresh this setting to confirm availability." : !value.eligible ? "Online presence sharing is only available to eligible adult accounts." : value.shareOnlinePresence ? "Presence sharing is enabled." : "Presence sharing is disabled."}</p>
      <div className="space-y-3 border-t border-border pt-3"><label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium"><span>Send read receipts</span><input type="checkbox" checked={readSetting?.value ?? false} disabled={busy || !verified || !value.eligible || !readSetting || !readSetting.eligible} onChange={(event) => void save("sendReadReceipts", event.target.checked)} aria-describedby="read-receipts-help read-receipts-state" className={controlClass} /></label><p id="read-receipts-help" className="text-sm leading-relaxed text-muted-foreground">Let people you message see when you’ve read their messages. This only applies to eligible adult conversations.</p><p id="read-receipts-state" className="text-sm text-muted-foreground">{!value.eligible || readSetting?.eligible === false ? "Read receipt sharing is only available to eligible adult accounts." : !readSetting ? "Read receipt setting is not available." : readSetting.value ? "Read receipt sharing is enabled." : "Read receipt sharing is disabled."}</p></div>
    </>}
    {busy && <p role="status" className="text-sm text-muted-foreground">{operation === "save" ? "Saving privacy setting…" : "Loading privacy setting…"}</p>}
    {!busy && message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
    {error && <div role="alert" className="space-y-2 text-sm text-destructive"><p>{error}</p><Button type="button" variant="outline" disabled={busy} onClick={() => void load()} className="min-h-11">Refresh privacy setting</Button></div>}
    {!error && value && !verified && <Button type="button" variant="outline" disabled={busy} onClick={() => void load()} className="min-h-11">Refresh privacy setting</Button>}
  </section>;
}
