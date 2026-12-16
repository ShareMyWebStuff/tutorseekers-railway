"use client";

import { useCallback, useId, useRef, useState, type FormEvent } from "react";
import { ShieldCheck, SquarePen } from "lucide-react";
import type { MessagingCapabilities, MessagingCreateResponse, MessagingRecipient } from "../../../shared/messaging";
import type { MessagingClient } from "../../lib/messaging/client/api";
import { isAbort, MessagingClientError, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { submissionFailure } from "../../lib/messaging/client/submission-status";
import { capabilityIdentity } from "../../lib/messaging/client/capabilities";
import { characterCount } from "../../lib/messaging/client/formatting";
import { useRequestScope } from "../../hooks/messaging/use-request-scope";
import { useCooldown } from "../../hooks/messaging/use-cooldown";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogDismiss, DialogTitle, DialogTrigger } from "../ui/dialog";
import { RecipientCombobox } from "./recipient-combobox";
import { fieldClass, Progress } from "./common";

export function NewMessageDialog({ api, capabilities, user, onCreated, onError, onUnavailable }: { api: MessagingClient; capabilities: MessagingCapabilities; user: { id: string; name: string }; onCreated(result: MessagingCreateResponse): void; onError(error: unknown): void; onUnavailable(): void }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [recipient, setRecipient] = useState<MessagingRecipient | null>(null);
  const [student, setStudent] = useState("");
  const [guardian, setGuardian] = useState(capabilities.mode === "minor" && capabilities.guardians.length === 1 ? capabilities.guardians[0].userId : "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [discard, setDiscard] = useState(false);
  const cooldown = useCooldown();
  const recipientRef = useRef<HTMLInputElement>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const guardianRef = useRef<HTMLSelectElement>(null);
  const busy = useRef(false);
  const logical = useRef<{ fingerprint: string; id: string } | null>(null);
  const { request } = useRequestScope();
  const supervised = capabilities.mode === "minor" || !!student;
  const studentId = capabilities.mode === "minor" ? user.id : student || undefined;
  const guardianId = capabilities.mode === "minor" ? guardian || undefined : student ? user.id : undefined;
  const readyForRecipient = capabilities.mode !== "minor" || !!guardian;
  const guardianName = capabilities.mode === "minor" ? capabilities.guardians.find((member) => member.userId === guardian)?.name : user.name;
  const studentName = capabilities.mode === "minor" ? user.name : capabilities.linkedStudents.find((member) => member.userId === student)?.name;
  const clear = () => { setSubject(""); setBody(""); setRecipient(null); setStudent(""); setGuardian(capabilities.mode === "minor" && capabilities.guardians.length === 1 ? capabilities.guardians[0].userId : ""); setErrors({}); setFailure(null); setDiscard(false); logical.current = null; };
  const close = () => { if (sending) return; if (subject.trim() || body.trim() || recipient) setDiscard(true); else setOpen(false); };
  const handleApiError = useCallback((error: unknown) => { onError(error); if (unavailableError(error)) onUnavailable(); }, [onError, onUnavailable]);
  const checkCapabilities = useCallback((fresh: MessagingCapabilities) => { if (capabilityIdentity(fresh) !== capabilityIdentity(capabilities)) { onUnavailable(); return false; } return true; }, [capabilities, onUnavailable]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current || cooldown.blocked) return;
    const invalid: Record<string, string> = {};
    if (!readyForRecipient) invalid.guardian = "Choose a supervising guardian.";
    if (!recipient) invalid.recipient = "Choose a tutor from the search results.";
    if (!subject.trim()) invalid.subject = "Enter a subject.";
    else if (characterCount(subject.trim()) > 150) invalid.subject = "Use no more than 150 characters.";
    if (!body.trim()) invalid.body = "Enter a message.";
    else if (characterCount(body) > 10_000) invalid.body = "Use no more than 10,000 characters.";
    setErrors(invalid);
    if (Object.keys(invalid).length) { if (invalid.guardian) guardianRef.current?.focus(); else (invalid.recipient ? recipientRef : invalid.subject ? subjectRef : bodyRef).current?.focus(); return; }
    if (!recipient) return;
    const fingerprint = JSON.stringify([recipient.userId, studentId, guardianId, subject.trim(), body]);
    if (logical.current?.fingerprint !== fingerprint) logical.current = { fingerprint, id: crypto.randomUUID() };
    busy.current = true; setSending(true); setFailure(null);
    try {
      const result = await request("create", (signal) => api.create({ tutorUserId: recipient.userId, ...(studentId ? { studentUserId: studentId } : {}), ...(guardianId ? { guardianUserId: guardianId } : {}), subject: subject.trim(), initialMessage: body, clientMessageId: logical.current!.id }, signal));
      clear(); setOpen(false); onCreated(result);
    } catch (error) {
      if (!isAbort(error)) { onError(error); if (unavailableError(error)) { onUnavailable(); return; } const failure = submissionFailure(error); setFailure(failure.status === "unconfirmed" ? failure.label.replace("Send reply", "Send message") : safeErrorMessage(error)); if (error instanceof MessagingClientError && error.status === 429) cooldown.begin(error.retryAfterMs); }
    } finally { busy.current = false; setSending(false); }
  }
  return <Dialog open={open} onOpenChange={(value) => { if (value) { setOpen(true); setDiscard(false); } else close(); }}><DialogTrigger asChild><Button type="button" disabled={!capabilities.canStart} className="min-h-11 gap-2 px-4 font-semibold"><SquarePen aria-hidden="true" className="size-4" />New message</Button></DialogTrigger><DialogContent onOpenAutoFocus={(event) => { event.preventDefault(); if (!readyForRecipient) guardianRef.current?.focus(); else recipientRef.current?.focus(); }} onInteractOutside={(event) => { event.preventDefault(); close(); }} onEscapeKeyDown={(event) => { event.preventDefault(); if (event.target instanceof HTMLElement && event.target.getAttribute("role") === "combobox" && event.target.getAttribute("aria-expanded") === "true") return; close(); }}>
    <DialogTitle>New message</DialogTitle><DialogDescription>Start a conversation about tuition.</DialogDescription><DialogDismiss onClick={close} disabled={sending} />
    {discard && <div role="alert" className="mt-4 rounded-lg border border-beacon-gold/80 bg-soft-honey/20 p-3"><p className="text-sm font-medium">Discard this unsent draft?</p><div className="mt-2 flex flex-wrap gap-2"><Button type="button" variant="outline" className="min-h-10" onClick={() => setDiscard(false)}>Keep writing</Button><Button type="button" variant="ghost" className="min-h-10" onClick={() => { clear(); setOpen(false); }}>Discard draft</Button></div></div>}
    <form onSubmit={(event) => void submit(event)} noValidate className="mt-6 space-y-5" aria-busy={sending}>
      {capabilities.mode === "guardian" && capabilities.linkedStudents.length > 0 && <div><label htmlFor={`${id}-student`} className="mb-1.5 block text-sm font-medium">This enquiry is for</label><select id={`${id}-student`} value={student} onChange={(event) => { setStudent(event.target.value); setRecipient(null); }} className={fieldClass} disabled={sending}><option value="">Myself</option>{capabilities.linkedStudents.map((member) => <option key={member.userId} value={member.userId}>{member.name}</option>)}</select></div>}
      {capabilities.mode === "minor" && capabilities.guardians.length > 1 && <div><label htmlFor={`${id}-guardian`} className="mb-1.5 block text-sm font-medium">Supervising parent or guardian</label><select ref={guardianRef} id={`${id}-guardian`} value={guardian} onChange={(event) => { setGuardian(event.target.value); setRecipient(null); }} className={fieldClass} aria-invalid={!!errors.guardian} aria-describedby={errors.guardian ? `${id}-guardian-error` : undefined} disabled={sending}><option value="">Choose your parent or guardian</option>{capabilities.guardians.map((member) => <option key={member.userId} value={member.userId}>{member.name}</option>)}</select>{errors.guardian && <p id={`${id}-guardian-error`} className="mt-1 text-sm text-destructive">{errors.guardian}</p>}</div>}
      <RecipientCombobox key={JSON.stringify([studentId, guardianId])} api={api} recipient={recipient} onSelect={setRecipient} inputRef={recipientRef} studentUserId={studentId} guardianUserId={guardianId} disabled={sending || !readyForRecipient} error={errors.recipient} onError={handleApiError} onCapabilities={checkCapabilities} />
      {supervised && <div className="flex gap-2.5 rounded-lg border border-ink-navy/12 bg-ink-navy/4 p-3 text-sm"><ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" /><div><p className="font-medium">Supervised conversation</p><p className="mt-1 text-xs leading-relaxed text-muted-foreground">{capabilities.mode === "minor" ? "Your parent or guardian will also be included in this conversation." : "You will be included as the supervising parent or guardian."}</p><p className="mt-2 text-xs">{[studentName, guardianName, recipient?.name].filter(Boolean).join(" · ")}</p></div></div>}
      <div><div className="mb-1.5 flex items-center justify-between gap-3"><label htmlFor={`${id}-subject`} className="text-sm font-medium">Subject</label><span id={`${id}-subject-count`} className={`text-xs ${characterCount(subject.trim()) > 150 ? "text-destructive" : "text-muted-foreground"}`}>{characterCount(subject.trim())}/150</span></div><input ref={subjectRef} id={`${id}-subject`} value={subject} onChange={(event) => setSubject(event.target.value)} className={fieldClass} aria-invalid={!!errors.subject} aria-describedby={`${id}-subject-count${errors.subject ? ` ${id}-subject-error` : ""}`} disabled={sending} autoComplete="off" />{errors.subject && <p id={`${id}-subject-error`} className="mt-1 text-sm text-destructive">{errors.subject}</p>}</div>
      <div><label htmlFor={`${id}-body`} className="mb-1.5 block text-sm font-medium">Message</label><textarea ref={bodyRef} id={`${id}-body`} value={body} onChange={(event) => setBody(event.target.value)} rows={6} className={`${fieldClass} min-h-36 resize-y whitespace-pre-wrap`} aria-invalid={!!errors.body} aria-describedby={`${id}-body-count${errors.body ? ` ${id}-body-error` : ""}`} disabled={sending} /><div className="mt-1 flex items-start justify-between gap-3">{errors.body ? <p id={`${id}-body-error`} className="text-sm text-destructive">{errors.body}</p> : <span className="text-xs text-muted-foreground">Plain text. Line breaks and mathematical symbols are welcome.</span>}<span id={`${id}-body-count`} className={`shrink-0 text-xs ${characterCount(body) > 10_000 ? "text-destructive" : "text-muted-foreground"}`}>{characterCount(body).toLocaleString("en-GB")}/10,000</span></div></div>
      {failure && <p role="alert" className="rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">{failure}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-4"><Button type="button" variant="outline" onClick={close} disabled={sending} className="min-h-11 px-4">Cancel</Button><Button type="submit" disabled={sending || cooldown.blocked} className="min-h-11 px-4">{sending ? <Progress>Sending message…</Progress> : "Send message"}</Button></div>
      <span className="sr-only" role="status">{sending ? "Sending message." : ""}</span>
    </form>
  </DialogContent></Dialog>;
}
