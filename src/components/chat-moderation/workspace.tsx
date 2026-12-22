"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Dialog } from "radix-ui";
import { authClient } from "../../lib/auth-client";
import { roomModerationActions, roomModerationStatusLabels, roomReportCategoryLabels, type RoomModerationAction, type RoomModerationActionInput, type RoomModerationQueueInput } from "../../../shared/chat-room-moderation";
import { isRoomModerationChanged } from "../../../shared/realtime/room-moderation-events";
import { createModerationApi } from "../../lib/chat-rooms/client/moderation-api";
import { createModerationController, type ModerationController } from "../../lib/chat-rooms/client/moderation-controller";
import { useRealtimeEvent, useRealtimeStatus } from "../realtime/realtime-bindings";
import { isRoomUnreadChangedEvent } from "../../../shared/realtime/room-unread-events";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { Button } from "../ui/button";
import { ModerationQueue } from "./queue";
import { moderationAssigneeLabel, moderationQueryString } from "../../../shared/chat-safeguarding";

const statusLabels = roomModerationStatusLabels;
const actionLabels: Record<RoomModerationAction, string> = { assign: "Assign investigator", start_review: "Start review", note: "Add review note", escalate: "Escalate to platform", remove: "Remove message", restore: "Restore message", resolve_no_action: "Resolve without removal", close_duplicate: "Close duplicate", reopen: "Reopen case" };
const confirmationLabels: Partial<Record<RoomModerationAction, string>> = { remove: "Confirm removal", restore: "Confirm restoration", escalate: "Confirm escalation", reopen: "Confirm reopening" };
const reasonActions = new Set<RoomModerationAction>(["remove", "restore", "escalate", "reopen", "resolve_no_action", "close_duplicate"]);
const validText = (value: string) => !!value.trim() && [...value.trim()].length <= 2000 && !/\u0000|\p{Cs}/u.test(value);
const localDate = (value: string) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
const field = "min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base";

export type ModerationWorkspaceProps = { userId: string; sessionId: string; roomId?: string; caseId?: string; administrator?: boolean; query?: RoomModerationQueueInput; paginationRecovered?: boolean };
export function ModerationWorkspace(props: ModerationWorkspaceProps) { return <ModerationOwner key={JSON.stringify([props.userId, props.sessionId, props.roomId ?? null, props.caseId ?? null, props.query ?? null])} {...props} />; }
function ModerationOwner({ userId, sessionId, roomId, caseId, administrator, query, paginationRecovered = false }: ModerationWorkspaceProps) {
  const [recoveryNotice, setRecoveryNotice] = useState(paginationRecovered), recoveryReady = useRef(false);
  const api = useMemo(() => createModerationApi({ userId, sessionId }), [userId, sessionId]);
  const [controller] = useState(() => createModerationController({ api, roomId, caseId, query }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot), session = authClient.useSession();
  const protectedContent = useRef<HTMLDivElement>(null), mount = useRef({ generation: 0 });
  const permitted = useRef(false), connectionEpoch = useRef<number | null>(null), realtime = useRealtimeStatus();
  const ready = state.access === "ready";
  useLayoutEffect(() => { const lifetime = mount.current, generation = ++lifetime.generation; controller.start(); return () => { controller.suspend(); queueMicrotask(() => { if (lifetime.generation === generation) controller.stop(); }); }; }, [controller]);
  const currentUser = session.data?.user.id, currentSession = session.data?.session.id, authError = session.error?.status;
  useLayoutEffect(() => {
    permitted.current = false;
    if (authError === 401 || authError === 403 || currentUser && (currentUser !== userId || currentSession !== sessionId) || !session.isPending && !session.isRefetching && !session.error && !session.data) controller.deny();
    else if (session.isPending || session.error || !realtime.isConnected) controller.suspend();
    else { permitted.current = true; if (connectionEpoch.current !== realtime.connectedAt) controller.suspend(); connectionEpoch.current = realtime.connectedAt; controller.resume(); }
  }, [controller, userId, sessionId, currentUser, currentSession, authError, session.isPending, session.isRefetching, session.error, session.data, realtime.isConnected, realtime.connectedAt]);
  useRealtimeEvent("chat:moderation-changed", value => { if (isRoomModerationChanged(value)) controller.invalidate(value.reset); });
  useRealtimeEvent("chat:unread-changed", value => { if (isRoomUnreadChangedEvent(value) && value.reset) controller.invalidate(true); });
  useEffect(() => {
    const hide = () => { if (protectedContent.current) { protectedContent.current.hidden = true; protectedContent.current.inert = true; } controller.suspend(); };
    const recover = () => { if (permitted.current && document.visibilityState === "visible" && document.hasFocus()) controller.resume(); else hide(); };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) { hide(); window.location.reload(); } else recover(); };
    const unsubscribe = subscribeLocalAuthInvalidation(action => { if (action === "suspend") hide(); else recover(); });
    window.addEventListener("focus", recover); window.addEventListener("blur", hide); window.addEventListener("online", recover); window.addEventListener("pagehide", hide); window.addEventListener("pageshow", restored); document.addEventListener("visibilitychange", recover);
    return () => { unsubscribe(); window.removeEventListener("focus", recover); window.removeEventListener("blur", hide); window.removeEventListener("online", recover); window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", restored); document.removeEventListener("visibilitychange", recover); };
  }, [controller]);
  const baseHref = administrator ? "/admin/chat-rooms/reports" : `/chat-rooms/${roomId}/moderation`;
  useEffect(() => {
    if (paginationRecovered && !caseId) {
      const search = moderationQueryString(query ?? {}, false);
      window.history.replaceState(null, "", baseHref + (search ? `?${search}` : ""));
    }
  }, [paginationRecovered, caseId, query, baseHref]);
  useEffect(() => {
    if (ready) recoveryReady.current = true;
    else if (recoveryReady.current || state.access === "denied") setRecoveryNotice(false);
  }, [ready, state.access]);
  const backHref = baseHref + (caseId && query && moderationQueryString(query, false) ? `?${moderationQueryString(query, false)}` : "");
  if (state.access === "denied") return <section className="mx-auto max-w-3xl space-y-4 px-5 py-10"><h1 className="text-2xl font-semibold">Report access is unavailable</h1>{state.notice && <p role="status">{state.notice}</p>}<p className="text-sm text-muted-foreground">Your current account or room permissions do not allow this case to be shown. Protected evidence has been cleared.</p><a href={backHref} className="inline-flex min-h-11 items-center underline">Back to message reports</a><a href="/dashboard" className="ml-5 inline-flex min-h-11 items-center underline">Back to dashboard</a></section>;
  return <section className="mx-auto w-full max-w-6xl space-y-5 px-4 py-8 sm:px-8">
    <a href={caseId ? backHref : administrator ? "/admin/chat-rooms" : `/chat-rooms/${roomId}/chat`} className="inline-flex min-h-11 items-center underline">{caseId ? "Back to message reports" : administrator ? "Back to chat room management" : "Back to room chat"}</a>
    <h1 className="text-3xl font-semibold">{caseId ? "Report case" : query?.view === "safeguarding" ? "Safeguarding" : "Message reports"}</h1>
    {!ready && <div role="status" className="space-y-3 rounded-xl border border-border p-4"><p>{state.access === "temporary" ? state.error : "Checking current report access…"}</p><Button type="button" className="min-h-11" onClick={() => { setRecoveryNotice(false); controller.refresh(); }}>Refresh reports</Button></div>}
    {recoveryNotice && <p role="status" className="rounded-lg border border-emerald-800/20 bg-emerald-50 p-3 text-sm">The investigation list has changed. You have been returned to the first matching page.</p>}
    {state.notice && <p role="status" className="rounded-lg border border-emerald-800/20 bg-emerald-50 p-3 text-sm">{state.notice}</p>}
    {ready && state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
    <div ref={protectedContent} hidden={!ready} inert={!ready} aria-hidden={!ready ? true : undefined} className="space-y-5">
      {caseId && state.detail ? <CaseDetail key={state.detail.case.id} controller={controller} ready={ready} /> : !caseId && <ModerationQueue controller={controller} query={query ?? {}} roomId={roomId} baseHref={baseHref} administrator={administrator} onInteraction={() => setRecoveryNotice(false)} />}
    </div>
  </section>;
}

function CaseDetail({ controller, ready }: { controller: ModerationController; ready: boolean }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot), detail = state.detail!;
  const [inspectionReason, setInspectionReason] = useState(""), [reporterReason, setReporterReason] = useState(""), [reason, setReason] = useState(""), [note, setNote] = useState(""), [assignee, setAssignee] = useState(""), [duplicate, setDuplicate] = useState(""), [validation, setValidation] = useState("");
  const [decision, setDecision] = useState<{ action: RoomModerationAction; revision: string; id: string } | null>(null), trigger = useRef<HTMLButtonElement | null>(null);
  const busy = state.busy !== null, row = detail.case;
  const choose = (action: RoomModerationAction, element: HTMLButtonElement) => { trigger.current = element; setDecision({ action, revision: row.revision, id: crypto.randomUUID() }); setValidation(""); if (action === "assign") void controller.candidates(); };
  const act = async () => {
    if (!decision || controller.getSnapshot().access !== "ready" || decision.revision !== controller.getSnapshot().detail?.case.revision) return;
    if (reasonActions.has(decision.action) && !validText(reason)) { setValidation("Enter a reason of up to 2,000 characters."); return; }
    if (decision.action === "note" && !validText(note)) { setValidation("Enter a review note of up to 2,000 characters."); return; }
    if (decision.action === "assign" && !state.candidates.some(value => value.identityId === assignee)) { setValidation("Choose a currently eligible investigator."); return; }
    if (decision.action === "close_duplicate" && !/^[0-9a-f-]{36}$/i.test(duplicate)) { setValidation("Enter the reference of the authorised original case."); return; }
    const input: RoomModerationActionInput = { action: decision.action, revision: decision.revision, clientActionId: decision.id,
      ...(reasonActions.has(decision.action) ? { reason: reason.trim() } : {}), ...(decision.action === "note" ? { text: note.trim() } : {}), ...(decision.action === "assign" ? { assigneeIdentityId: assignee } : {}), ...(decision.action === "close_duplicate" ? { duplicateOfCaseId: duplicate } : {}) };
    if (await controller.action(input)) { setDecision(null); setReason(""); setNote(""); setAssignee(""); setDuplicate(""); }
  };
  return <div data-case-id={row.id} className="space-y-5">
    <div className="space-y-2 rounded-xl border border-border bg-card p-4"><h2 className="break-words text-xl font-semibold [overflow-wrap:anywhere]">{row.roomName}</h2><p className="text-xs text-muted-foreground">Reference {row.id}</p><p className="text-sm">{statusLabels[row.status]} · <span className="capitalize">{row.priority}</span> · {roomReportCategoryLabels[row.category]}</p><p className="text-xs text-muted-foreground">Submitted {localDate(row.createdAt)} · {row.reportCount} reports · {moderationAssigneeLabel(row.assigneeIdentityId, row.assigneeName)}</p>{row.protected && <p className="text-sm font-medium">Protected platform investigation</p>}</div>
    {detail.capabilities.inspect && <form className="space-y-3 rounded-xl border border-border p-4" onSubmit={event => { event.preventDefault(); if (!validText(inspectionReason)) setValidation("Enter an inspection reason of up to 2,000 characters."); else { setValidation(""); void controller.inspect(inspectionReason.trim()); } }}><p className="text-sm text-muted-foreground">Inspect only this reported message and any authorised versions. Access is recorded; surrounding conversation history is not provided.</p><label className="block space-y-1 text-sm font-medium"><span>Inspection reason</span><input className={field} value={inspectionReason} onChange={event => setInspectionReason(event.target.value)} maxLength={2000} disabled={busy} /></label><Button type="submit" className="min-h-11" disabled={busy}>Inspect reported message</Button></form>}
    {state.evidence && <section aria-label="Protected message evidence" className="space-y-3 rounded-xl border-2 border-border bg-card p-4"><h2 className="text-lg font-semibold">{state.evidence.versions?"Original message evidence":"Message evidence"}</h2><p className="text-xs text-muted-foreground">{state.evidence.message.authorLabel ?? "Protected author"} · {localDate(state.evidence.message.createdAt)}</p><p className="break-words text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{state.evidence.message.body}</p>
      {state.evidence.attachments?.map(file=><EvidenceDownload key={file.id} file={file} room={detail.case.roomId}
        caseId={detail.case.id} revision={state.evidence!.revision} reason={inspectionReason.trim()}/>)}
      {state.evidence.versions?.map((version,i,all)=><article key={version.revision} className="space-y-2 border-t pt-2 text-sm">
        <h3 className="font-semibold">{i===0?"Original":"Revision "+i}{version.reported?" · Reported":""}{i===all.length-1?" · Current":""}</h3>
        <time dateTime={version.acceptedAt}>{localDate(version.acceptedAt)}</time>
        {i>0&&<p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{version.body}</p>}
      </article>)}<p className="text-xs">Current state: {state.evidence.message.removed ? "Removed from ordinary conversation" : "Visible under ordinary room permissions"}</p>{state.evidence.pin&&<Button type="button" variant="outline" disabled={busy} onClick={()=>void controller.setEvidencePin()}>{state.evidence.pin.pinned?"Unpin message":"Pin message"}</Button>}<section aria-label="Protected review notes" className="space-y-2"><h3 className="font-semibold">Protected review notes and decisions</h3>{state.evidence.actions.map(item => <article key={item.id} className="rounded-lg border border-border p-3 text-sm"><p>{item.kind.replaceAll("_", " ")} · {item.actorName ?? "Former investigator"} · {localDate(item.createdAt)}</p>{item.reason && <p className="mt-2 break-words whitespace-pre-wrap [overflow-wrap:anywhere]">{item.reason}</p>}</article>)}</section>{state.evidence.nextCursor && <Button type="button" variant="outline" disabled={busy || !validText(inspectionReason)} onClick={() => void controller.inspect(inspectionReason.trim(), state.evidence!.nextCursor!)}>Older investigation activity</Button>}<p className="text-xs text-muted-foreground">Up to 90 inspected activity entries are kept in this tab. Inspect again to return to the latest activity.</p></section>}
    {detail.capabilities.reporterDetails && <form className="space-y-3 rounded-xl border border-border p-4" onSubmit={event => { event.preventDefault(); if (!validText(reporterReason)) setValidation("Enter a reporter inspection reason of up to 2,000 characters."); else { setValidation(""); void controller.reporters(reporterReason.trim()); } }}><p className="text-sm text-muted-foreground">Reporter identities and potentially identifying explanations require a separate protected inspection.</p><label className="block space-y-1 text-sm font-medium"><span>Reporter inspection reason</span><input className={field} value={reporterReason} onChange={event => setReporterReason(event.target.value)} maxLength={2000} disabled={busy} /></label><Button type="submit" variant="outline" className="min-h-11" disabled={busy}>Inspect reporter details</Button></form>}
    {state.reporters && <section aria-label="Protected reporter details" className="space-y-3 rounded-xl border-2 border-border p-4"><h2 className="text-lg font-semibold">Protected reporter details</h2>{state.reporters.reports.map(report => <article key={report.id} className="space-y-2 rounded-lg border border-border p-3"><p className="text-sm font-medium">{report.reporterLabel ?? "Former account"}</p><p className="text-xs text-muted-foreground">{report.reporterIdentityId} · {localDate(report.createdAt)} · {report.messageRevision?"Revision "+report.messageRevision:"Original"}</p><p className="text-sm">{roomReportCategoryLabels[report.category]}</p><p className="break-words text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{report.information || "No additional information supplied."}</p></article>)}{state.reporters.nextCursor && <Button type="button" variant="outline" disabled={busy} onClick={() => void controller.reporters(reporterReason, state.reporters!.nextCursor!)}>Inspect next reporter page</Button>}</section>}
    <section aria-label="Case actions" className="space-y-3"><h2 className="text-lg font-semibold">Case actions</h2><div className="flex flex-wrap gap-2">{roomModerationActions.filter(action => detail.capabilities.actions.includes(action)).map(action => <Button key={action} type="button" className="min-h-11" variant={action === "remove" ? "destructive" : "outline"} disabled={busy} onClick={event => choose(action, event.currentTarget)}>{actionLabels[action]}</Button>)}</div></section>
    <section className="space-y-2"><h2 className="text-lg font-semibold">Case activity</h2>{detail.actions.map(item => <p key={item.id} className="text-sm text-muted-foreground">{item.kind.replaceAll("_", " ")} · {localDate(item.createdAt)}</p>)}</section>
    {validation && <p role="alert" className="text-sm text-destructive">{validation}</p>}
    <Dialog.Root open={!!decision && ready} onOpenChange={open => { if (!open && !busy) setDecision(null); }}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-ink-navy/45" /><Dialog.Content data-moderation-confirmation className="fixed left-1/2 top-1/2 z-50 max-h-[95dvh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-y-auto rounded-xl border border-border bg-background p-5 outline-none" onCloseAutoFocus={event => { event.preventDefault(); if (controller.getSnapshot().access === "ready") trigger.current?.focus({ preventScroll: true }); }}>
      <Dialog.Title className="text-xl font-semibold">{decision ? actionLabels[decision.action] : "Review decision"}</Dialog.Title><Dialog.Description className="text-sm text-muted-foreground">Review this decision before confirming. It will be recorded in protected case history.</Dialog.Description>
      {decision && reasonActions.has(decision.action) && <label className="block space-y-1 text-sm font-medium"><span>Moderation reason</span><textarea rows={3} className="w-full rounded-lg border border-input bg-background p-3 text-base" value={reason} onChange={event => setReason(event.target.value)} maxLength={4000} disabled={busy} /></label>}
      {decision?.action === "note" && <label className="block space-y-1 text-sm font-medium"><span>Internal review note</span><textarea rows={4} className="w-full rounded-lg border border-input bg-background p-3 text-base" value={note} onChange={event => setNote(event.target.value)} maxLength={4000} disabled={busy} /></label>}
      {decision?.action === "assign" && <label className="block space-y-1 text-sm font-medium"><span>Assign investigator</span><select aria-label="Assign investigator" className={field} value={assignee} onChange={event => setAssignee(event.target.value)} disabled={busy}><option value="">Choose an eligible investigator</option>{state.candidates.map(value => <option key={value.identityId} value={value.identityId}>{value.name ?? "Authorised investigator"} ({value.authority.replaceAll("_", " ")})</option>)}</select></label>}
      {decision?.action === "close_duplicate" && <label className="block space-y-1 text-sm font-medium"><span>Original case reference</span><input className={field} value={duplicate} onChange={event => setDuplicate(event.target.value)} disabled={busy} /></label>}
      {decision && decision.revision !== row.revision && <p role="alert" className="text-sm">This case changed. Cancel and review its current state before confirming.</p>}{validation && <p role="alert" className="text-sm text-destructive">{validation}</p>}{state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      <div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => setDecision(null)}>Cancel decision</Button><Button type="button" className="min-h-11" disabled={busy || !decision || decision.revision !== row.revision} onClick={() => void act()}>{decision ? confirmationLabels[decision.action] ?? `Confirm ${actionLabels[decision.action].toLowerCase()}` : "Confirm decision"}</Button></div>
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  </div>;
}

function EvidenceDownload({file,caseId,revision,reason,room}:{file:{id:string;name:string};caseId:string;revision:string;reason:string;room:string}){
  const active=useRef<AbortController|null>(null);
  const [failed,setFailed]=useState(false);
  useLayoutEffect(()=>()=>active.current?.abort(),[caseId,revision,room]);
  async function inspect(){
    active.current?.abort();
    const owner=new AbortController();
    active.current=owner;
    setFailed(false);
    try{
      const result=await fetch("/api/chat-rooms/"+room+"/attachments/"+file.id+"/evidence",{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({caseId,revision,reason}),
        cache:"no-store",signal:owner.signal});
      if(!result.ok)throw Error();
      const bytes=await result.blob();
      if(owner.signal.aborted)return;
      const link=document.createElement("a");
      link.href=URL.createObjectURL(bytes);link.download=file.name;link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    }catch{if(!owner.signal.aborted)setFailed(true);}
  }
  return <div><p className="break-all">{file.name}</p>
    <Button disabled={!validText(reason)} onClick={()=>void inspect()} type="button">Download evidence and record access</Button>
    {failed&&<p role="alert">Evidence unavailable. Check your access and inspection reason.</p>}</div>;
}
