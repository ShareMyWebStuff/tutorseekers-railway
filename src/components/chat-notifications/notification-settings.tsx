"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GroupNotificationPreferences } from "../../../shared/chat-room-notification-preferences";
import { createGroupNotificationApi, type GroupNotificationUpdate } from "../../lib/chat-rooms/client/notification-api";
import { MessagingClientError, isAbort } from "../../lib/messaging/client/errors";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { useGroupNotifications } from "./notification-provider";
import { Button } from "../ui/button";

export function GroupNotificationSettings({ accountUserId, accountSessionId }: { accountUserId: string; accountSessionId: string }) {
  return <SettingsOwner key={JSON.stringify([accountUserId, accountSessionId])} userId={accountUserId} sessionId={accountSessionId} />;
}
function SettingsOwner({ userId, sessionId }: { userId: string; sessionId: string }) {
  const api = useMemo(() => createGroupNotificationApi({ userId, sessionId }), [userId, sessionId]);
  const [confirmed, setConfirmed] = useState<GroupNotificationPreferences | null>(null), [draft, setDraft] = useState<GroupNotificationUpdate | null>(null);
  const [busy, setBusy] = useState<"load" | "save" | null>(null), [error, setError] = useState(""), [message, setMessage] = useState(""), [suspended, setSuspended] = useState(false), [conflict, setConflict] = useState(false), [isDirty, setDirty] = useState(false);
  const request = useRef<AbortController | null>(null), active = useRef(false), dirty = useRef(false), blocked = useRef(false);
  const { refresh } = useGroupNotifications();
  const load = useCallback(async () => {
    if (!active.current || request.current || blocked.current) return;
    const abort = new AbortController(); request.current = abort; setBusy("load"); setError(""); setMessage("");
    try { const value = await api.get(abort.signal); if (!active.current || abort.signal.aborted || request.current !== abort) return; setConfirmed(value); setConflict(false); setDraft(current => dirty.current && current ? { ...current, revision: value.revision } : value); }
    catch (failure) { if (!active.current || isAbort(failure)) return; setError(failure instanceof MessagingClientError && (failure.status === 401 || failure.status === 403) ? "Please sign in with an eligible adult account to manage group notifications." : "We couldn’t load your group notification preferences. Your unsaved choices are kept. Try again."); }
    finally { if (request.current === abort) { request.current = null; if (active.current) setBusy(null); } }
  }, [api]);
  useEffect(() => {
    active.current = true; queueMicrotask(() => { if (active.current) void load(); });
    const unsubscribe = subscribeLocalAuthInvalidation(action => {
      request.current?.abort(); request.current = null; setBusy(null);
      // A pending sign-out may fail. Conceal the choices immediately, retaining
      // only this owner's in-memory draft until confirmed identity replacement.
      if (action === "suspend") { blocked.current = true; setSuspended(true); setError(""); setMessage(""); }
      else { blocked.current = false; setSuspended(false); void load(); }
    });
    return () => { active.current = false; request.current?.abort(); request.current = null; unsubscribe(); };
  }, [load]);
  const change = (values: Partial<GroupNotificationUpdate>) => { dirty.current = true; setDirty(true); setMessage(""); setDraft(current => current ? { ...current, ...values } : current); };
  const save = async () => {
    if (!draft || !confirmed || request.current || blocked.current || conflict) return;
    const abort = new AbortController(); request.current = abort; setBusy("save"); setError(""); setMessage("");
    try {
      const value = await api.update({ enabled: draft.enabled, sound: draft.sound, content: draft.content, revision: confirmed.revision }, abort.signal);
      if (!active.current || abort.signal.aborted || request.current !== abort) return;
      setConfirmed(value); setDraft(value); dirty.current = false; setDirty(false); setMessage("Group notification preferences saved."); refresh();
    } catch (failure) {
      if (!active.current || isAbort(failure)) return;
      if (failure instanceof MessagingClientError && failure.status === 409) { setConflict(true); setError("Your preferences changed on another device. Refresh preferences to review your saved settings before saving these choices."); }
      else setError("We couldn’t save your group notification preferences. Your unsaved choices are kept. Try again.");
    } finally { if (request.current === abort) { request.current = null; if (active.current) setBusy(null); } }
  };
  const available = !!draft && !!confirmed && !suspended;
  return <section aria-labelledby="group-notification-heading" className="space-y-3 border-t border-border pt-5">
    <h2 id="group-notification-heading" className="text-xl font-semibold">Group chat notifications</h2>
    <p className="text-sm leading-relaxed text-muted-foreground">Choose in-app alerts for new group messages. These settings are separate from private messages, browser push and email. Muting never changes unread counts or room access.</p>
    <fieldset hidden={suspended} inert={suspended} disabled={!available || busy !== null} className="space-y-3">
      <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium"><span>Group chat in-app notifications</span><input type="checkbox" checked={draft?.enabled ?? true} onChange={event => change({ enabled: event.target.checked })} aria-describedby="group-notification-enabled-help" className="size-5 shrink-0 accent-ink-navy" /></label>
      <p id="group-notification-enabled-help" className="text-xs text-muted-foreground">Show unobtrusive alerts while you use TutorSeekers. Turning this off overrides every room setting.</p>
      <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium"><span>Group chat notification sounds</span><input type="checkbox" checked={draft?.sound ?? false} onChange={event => change({ sound: event.target.checked })} aria-describedby="group-notification-sound-help" className="size-5 shrink-0 accent-ink-navy" /></label>
      <p id="group-notification-sound-help" className="text-xs text-muted-foreground">Play a short tone after you interact with this page, where your browser permits it. Sounds are off by default and limited to once every ten seconds.</p>
      <label className="block space-y-2 text-sm font-medium"><span>Group chat notification content</span><select value={draft?.content ?? "generic"} onChange={event => change({ content: event.target.value as "generic" | "room_name" })} aria-describedby="group-notification-content-help" className="min-h-11 w-full rounded-lg border border-input bg-background px-3"><option value="generic">Generic notification</option><option value="room_name">Include authorised room name</option></select></label>
      <p id="group-notification-content-help" className="text-xs text-muted-foreground">Generic alerts keep room names private. Alerts never include message contents or sender names.</p>
    </fieldset>
    {busy && <p role="status" className="text-sm text-muted-foreground">{busy === "load" ? "Loading group notification preferences…" : "Saving group notification preferences…"}</p>}
    {message && <p role="status" className="text-sm">{message}</p>}{error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex flex-wrap gap-2"><Button type="button" className="min-h-11 h-auto whitespace-normal" disabled={!available || !!busy || conflict || !isDirty} onClick={() => void save()}>Save group notification preferences</Button><Button type="button" variant="outline" className="min-h-11 h-auto whitespace-normal" disabled={!!busy || suspended} onClick={() => void load()}>Refresh preferences</Button></div>
  </section>;
}
