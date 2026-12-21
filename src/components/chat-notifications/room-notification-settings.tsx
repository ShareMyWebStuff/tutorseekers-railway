"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell, BellOff } from "lucide-react";
import { authClient } from "../../lib/auth-client";
import type { RoomNotificationPreference } from "../../../shared/chat-room-notification-preferences";
import { createGroupNotificationApi, type RoomNotificationUpdate } from "../../lib/chat-rooms/client/notification-api";
import { MessagingClientError, isAbort } from "../../lib/messaging/client/errors";
import { useGroupNotifications } from "./notification-provider";
import { Button } from "../ui/button";

export function RoomMutedIndicator({ roomId }: { roomId: string }) {
  const { rooms, watch } = useGroupNotifications();
  useEffect(() => watch(roomId), [roomId, watch]);
  if (!rooms[roomId]?.muted) return null;
  return <span data-room-muted={roomId} className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2 py-1 text-xs"><BellOff aria-hidden="true" className="size-3.5" />Notifications muted</span>;
}

export function RoomNotificationSettings({ roomId, enabled }: { roomId: string; enabled: boolean }) {
  const session = authClient.useSession(), userId = session.data?.user.id, sessionId = session.data?.session.id;
  if (!userId || !sessionId || !enabled) return null;
  return <RoomNotificationOwner key={JSON.stringify([roomId, userId, sessionId])} roomId={roomId} userId={userId} sessionId={sessionId} />;
}
function RoomNotificationOwner({ roomId, userId, sessionId }: { roomId: string; userId: string; sessionId: string }) {
  const api = useMemo(() => createGroupNotificationApi({ userId, sessionId }), [userId, sessionId]);
  const { refresh } = useGroupNotifications();
  const [open, setOpen] = useState(false), [value, setValue] = useState<RoomNotificationPreference | null>(null), [selection, setSelection] = useState("keep"), [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState(""), [conflict, setConflict] = useState(false);
  const request = useRef<AbortController | null>(null), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; request.current?.abort(); request.current = null; }; }, []);
  const load = useCallback(async () => {
    if (request.current) return;
    const abort = new AbortController(); request.current = abort; setBusy(true); setError("");
    try { const result = await api.room(roomId, abort.signal); if (!active.current || abort.signal.aborted || request.current !== abort) return; setValue(result); setConflict(false); }
    catch (failure) { if (!active.current || isAbort(failure)) return; setError("We couldn’t load this room’s notification setting. Try again."); }
    finally { if (request.current === abort) { request.current = null; if (active.current) setBusy(false); } }
  }, [api, roomId]);
  const save = async () => {
    if (!value || request.current || selection === "keep" || conflict) return;
    const input: RoomNotificationUpdate = selection === "inherit" || selection === "enabled" || selection==="mentions" ? { revision: value.revision, mode: selection } : { revision: value.revision, mode: "muted", ...(selection === "muted" ? {} : { muteFor: Number(selection) as 3600 | 28800 | 86400 | 604800 }) };
    const abort = new AbortController(); request.current = abort; setBusy(true); setError(""); setMessage("");
    try { const result = await api.room(roomId, abort.signal, input, value.context); if (!active.current || abort.signal.aborted || request.current !== abort) return; setValue(result); setSelection("keep"); setMessage("Room notification preference saved."); refresh(); }
    catch (failure) { if (!active.current || isAbort(failure)) return; if (failure instanceof MessagingClientError && failure.status === 409) { setConflict(true); setError("This setting or membership changed. Refresh the saved preference before saving your choice."); } else setError("We couldn’t save this room’s notification preference. Your choice is kept. Try again."); }
    finally { if (request.current === abort) { request.current = null; if (active.current) setBusy(false); } }
  };
  const toggle = () => { setOpen(current => !current); if (!open) { setSelection("keep"); setMessage(""); void load(); } };
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2"><Button type="button" variant="outline" className="min-h-11" aria-expanded={open} aria-controls="room-notification-options" onClick={toggle}><Bell aria-hidden="true" className="size-4" />Room notifications</Button><RoomMutedIndicator roomId={roomId} /></div>
    {open && <section id="room-notification-options" aria-label="Room notification preferences" className="max-w-lg space-y-3 rounded-lg border border-border bg-background p-3">
      {value && <p className="text-xs text-muted-foreground">{value.muted ? value.muteUntil ? <>Notifications muted until <time dateTime={value.muteUntil}>{new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value.muteUntil))}</time>.</> : "Notifications muted indefinitely." : value.mode==="mentions" ? "Only direct mentions notify you, subject to your global setting." : value.mode === "enabled" ? "New-message notifications enabled, subject to your global setting." : "Using your global notification setting."}</p>}
      <label className="block space-y-1 text-sm font-medium"><span>Notification setting for this room</span><select className="min-h-11 w-full rounded-lg border border-input bg-background px-2" value={selection} disabled={busy || !value} onChange={event => { setSelection(event.target.value); setMessage(""); }}><option value="keep">Keep current setting</option><option value="inherit">Use global settings</option><option value="enabled">Notify me about new messages</option><option value="mentions">Mentions only</option><option value="3600">Mute for 1 hour</option><option value="28800">Mute for 8 hours</option><option value="86400">Mute for 24 hours</option><option value="604800">Mute for 7 days</option><option value="muted">Mute indefinitely</option></select></label>
      {value?.muted && <Button type="button" variant="outline" disabled={busy} onClick={() => { setSelection(value.mode==="mentions"?"mentions":"inherit"); setMessage("Choose Save room notification preference to unmute."); }}>Unmute</Button>}
      <p className="text-xs text-muted-foreground">Muting keeps your messages, unread badges and room participation available. Global notification disable always takes precedence.</p>
      {busy && <p role="status" className="text-xs">Checking or saving room notification preferences…</p>}{message && <p role="status" className="text-xs">{message}</p>}{error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2"><Button type="button" className="min-h-11 h-auto whitespace-normal" disabled={busy || !value || selection === "keep" || conflict} onClick={() => void save()}>Save room notification preference</Button><Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void load()}>Refresh room preference</Button></div>
    </section>}
  </div>;
}
