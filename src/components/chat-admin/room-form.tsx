"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleAlert, LoaderCircle, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AdminRoomConfiguration } from "@/lib/chat-rooms/admin-types";
import { chatRoomLimits } from "@/lib/chat-rooms/validation";
import { AdminConfirmDialog } from "./confirm-dialog";
import { useChatAdminScope } from "./session-boundary";
import { controlClass, panelClass, linkClass } from "./presentation";
import { readAdminMutation, roomFormValues, significantRoomChanges, utcExpiryFromForm, type AdminMutationError, type RoomFormField } from "./form-utils";

const fieldLabels: Record<RoomFormField, string> = {
  name: "Room name", description: "Description", subject: "Subject", educationLevel: "Education level",
  visibility: "Visibility", audience: "Audience", postingMode: "Posting permissions", maxMembers: "Maximum members",
  rules: "Room rules", expiresAt: "Expiry date and time (UTC)",
};

export function RoomForm({ room, requestId }: { room?: AdminRoomConfiguration; requestId?: string }) {
  const router = useRouter();
  const scope = useChatAdminScope();
  const [snapshot] = useState(() => ({
    values: roomFormValues(room),
    expectedVersion: room?.version,
    requestId,
  }));
  const initial = snapshot.values;
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<AdminMutationError | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmation, setConfirmation] = useState<"publish" | "edit" | null>(null);
  const submitting = useRef(false);
  const confirmed = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const draftRef = useRef<HTMLButtonElement>(null);
  const publishRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const warnings = room ? significantRoomChanges(initial, values, room.status) : [];
  const editHref = room ? `/admin/chat-rooms/${encodeURIComponent(room.id)}/edit` : "/admin/chat-rooms/new";
  const cancelHref = room ? `/admin/chat-rooms/${encodeURIComponent(room.id)}` : "/admin/chat-rooms";

  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  function fieldProps(field: RoomFormField) {
    return {
      id: field, name: field, value: values[field], disabled: pending,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setValues(current => ({ ...current, [field]: event.target.value })),
      "aria-invalid": Boolean(error?.fieldErrors?.[field]),
      "aria-describedby": `${field}-hint${error?.fieldErrors?.[field] ? ` ${field}-error` : ""}`,
      className: controlClass,
    };
  }
  function fieldError(field: RoomFormField) {
    return error?.fieldErrors?.[field] ? <p id={`${field}-error`} className="text-sm font-medium text-destructive">{error.fieldErrors[field]}</p> : null;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const intent = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") ?? (room ? "save" : "draft");
    if (!confirmed.current && ((room && warnings.length) || (!room && intent === "publish"))) {
      setConfirmation(room ? "edit" : "publish");
      return;
    }
    const confirmedSignificant = confirmed.current;
    confirmed.current = false;
    setConfirmation(null);
    const fields = { ...values, maxMembers: Number(values.maxMembers), expiresAt: utcExpiryFromForm(values.expiresAt) };
    const patch = Object.fromEntries(Object.entries(fields).filter(([key]) => values[key as RoomFormField] !== initial[key as RoomFormField]));
    if (room && !Object.keys(patch).length) {
      setError({ code: "INVALID_INPUT", message: "Change at least one setting before saving." });
      return;
    }
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(room ? `/api/admin/chat-rooms/${encodeURIComponent(room.id)}` : "/api/admin/chat-rooms", {
        method: room ? "PATCH" : "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Chat-Administration-Scope": scope },
        body: JSON.stringify(room ? { expectedVersion: snapshot.expectedVersion, patch, ...(confirmedSignificant ? { confirmedSignificant: true } : {}) } : { requestId: snapshot.requestId, ...fields, status: intent === "publish" ? "active" : "draft" }),
      });
      const result = await readAdminMutation(response);
      if (result.error || !result.room) {
        setError(result.error ?? { code: "UNAVAILABLE", message: "The room could not be saved. Please try again." });
        return;
      }
      router.push(`/admin/chat-rooms/${encodeURIComponent(result.room.id)}?success=${room ? "updated" : "created"}`);
      router.refresh();
    } catch {
      setError({ code: "UNAVAILABLE", message: "The room could not be saved. Check your connection and try again. Your entries have been kept." });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <>
    <form ref={formRef} onSubmit={submit} noValidate className="space-y-6" aria-busy={pending}>
      {error && <div ref={errorRef} tabIndex={-1} role="alert" className="space-y-3 rounded-xl border border-destructive/40 bg-destructive/5 p-5 outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <h2 className="flex items-start gap-2 font-semibold"><CircleAlert className="mt-0.5 size-5 shrink-0" aria-hidden="true" />{error.code === "CONFLICT" ? "This room has been updated by another administrator." : "The room could not be saved"}</h2>
        <p className="text-sm">{error.code === "CONFLICT" ? "Review the latest settings before saving your changes. Your entries have been kept." : error.message}</p>
        {error.fieldErrors && <ul className="list-disc space-y-1 pl-5 text-sm">{Object.entries(error.fieldErrors).map(([field, message]) => field in fieldLabels && <li key={field}><a className={linkClass} href={`#${field}`} onClick={event => { event.preventDefault(); document.getElementById(field)?.focus(); }}>{fieldLabels[field as RoomFormField]}: {message}</a></li>)}</ul>}
        {error.code === "CONFLICT" && <a href={editHref} className={`${linkClass} inline-block min-h-11 py-2 text-sm font-semibold`}>Reload latest settings (discards unsaved changes)</a>}
      </div>}

      <section className={panelClass} aria-labelledby="room-basics-heading">
        <div className="mb-6 space-y-1"><h2 id="room-basics-heading" className="text-xl font-semibold">Room details</h2><p className="text-sm text-muted-foreground">Help members understand what this room is for.</p></div>
        <div className="space-y-5">
          <div className="space-y-2"><label htmlFor="name" className="text-sm font-semibold">Room name <span className="font-normal">(required)</span></label><input {...fieldProps("name")} required autoComplete="off" placeholder="e.g. GCSE Mathematics" /><p id="name-hint" className="text-xs text-muted-foreground">{chatRoomLimits.nameMinimum}–{chatRoomLimits.nameMaximum} meaningful characters.</p>{fieldError("name")}</div>
          <div className="space-y-2"><label htmlFor="description" className="text-sm font-semibold">Description</label><textarea {...fieldProps("description")} rows={4} /><p id="description-hint" className="text-xs text-muted-foreground">Explain what members can discuss. Up to {chatRoomLimits.descriptionMaximum.toLocaleString("en-GB")} characters; plain text.</p>{fieldError("description")}</div>
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="min-w-0 space-y-2"><label htmlFor="subject" className="text-sm font-semibold">Subject</label><input {...fieldProps("subject")} placeholder="e.g. Mathematics" /><p id="subject-hint" className="text-xs text-muted-foreground">Optional, up to {chatRoomLimits.metadataMaximum} characters.</p>{fieldError("subject")}</div>
            <div className="min-w-0 space-y-2"><label htmlFor="educationLevel" className="text-sm font-semibold">Education level</label><input {...fieldProps("educationLevel")} placeholder="e.g. GCSE" /><p id="educationLevel-hint" className="text-xs text-muted-foreground">Optional, up to {chatRoomLimits.metadataMaximum} characters.</p>{fieldError("educationLevel")}</div>
          </div>
        </div>
      </section>

      <section className={panelClass} aria-labelledby="room-access-heading">
        <div className="mb-6 space-y-1"><h2 id="room-access-heading" className="text-xl font-semibold">Access and participation</h2><p className="text-sm text-muted-foreground">Eligibility and existing member restrictions always apply.</p></div>
        <div className="grid gap-5 sm:grid-cols-2">
          <div className="min-w-0 space-y-2"><label htmlFor="visibility" className="text-sm font-semibold">Visibility <span className="font-normal">(required)</span></label><select {...fieldProps("visibility")}><option value="private">Private</option><option value="approval_required">Approval required</option><option value="public">Public</option></select><p id="visibility-hint" className="text-xs leading-relaxed text-muted-foreground">Public: eligible members can discover and join. Approval required: joining needs approval. Private: invitation only, hidden from ordinary discovery.</p>{fieldError("visibility")}</div>
          <div className="min-w-0 space-y-2"><label htmlFor="audience" className="text-sm font-semibold">Audience <span className="font-normal">(required)</span></label><select {...fieldProps("audience")}><option value="adults">Eligible adults</option><option value="verified_tutors">Verified adult tutors</option><option value="adult_students">Adult students</option><option value="adult_guardians">Adult parents and guardians</option>{values.audience === "supervised" && <option value="supervised" disabled>Supervised groups — unavailable</option>}</select><p id="audience-hint" className="text-xs text-muted-foreground">All participants must meet current adult eligibility requirements. Supervised groups are unavailable.</p>{fieldError("audience")}</div>
          <div className="min-w-0 space-y-2"><label htmlFor="postingMode" className="text-sm font-semibold">Posting permissions <span className="font-normal">(required)</span></label><select {...fieldProps("postingMode")}><option value="all_members">All eligible active members</option><option value="moderators_only">Moderators only</option>{room?.ownershipType === "tutor" && <option value="owner_only">Tutor owner only</option>}</select><p id="postingMode-hint" className="text-xs text-muted-foreground">Room status and independent restrictions also control posting.</p>{fieldError("postingMode")}</div>
          <div className="min-w-0 space-y-2"><label htmlFor="maxMembers" className="text-sm font-semibold">Maximum members <span className="font-normal">(required)</span></label><input {...fieldProps("maxMembers")} type="number" inputMode="numeric" min={1} max={room?.ownershipType === "tutor" ? chatRoomLimits.tutorMaximumCapacity : chatRoomLimits.platformMaximumCapacity} step={1} required /><p id="maxMembers-hint" className="text-xs text-muted-foreground">Up to {(room?.ownershipType === "tutor" ? chatRoomLimits.tutorMaximumCapacity : chatRoomLimits.platformMaximumCapacity).toLocaleString("en-GB")} active members. Cannot be lower than current active membership.</p>{fieldError("maxMembers")}</div>
        </div>
      </section>

      <section className={panelClass} aria-labelledby="room-rules-heading">
        <h2 id="room-rules-heading" className="mb-6 text-xl font-semibold">Rules and expiry</h2>
        <div className="space-y-5">
          <div className="space-y-2"><label htmlFor="rules" className="text-sm font-semibold">Room rules</label><textarea {...fieldProps("rules")} rows={5} /><p id="rules-hint" className="text-xs text-muted-foreground">Optional plain text, up to {chatRoomLimits.rulesMaximum.toLocaleString("en-GB")} characters.</p>{fieldError("rules")}</div>
          <div className="max-w-md space-y-2"><label htmlFor="expiresAt" className="text-sm font-semibold">Expiry date and time (UTC)</label><input {...fieldProps("expiresAt")} type="datetime-local" step={60} /><p id="expiresAt-hint" className="text-xs leading-relaxed text-muted-foreground">Optional. Enter UTC, not local time. UTC does not change for daylight saving; during British Summer Time, UTC is one hour behind UK local time. Leave empty for no expiry.</p>{fieldError("expiresAt")}</div>
        </div>
      </section>

      {!room && <p className="flex items-start gap-2 text-sm text-muted-foreground"><ShieldCheck className="mt-0.5 size-5 shrink-0" aria-hidden="true" />This creates a platform-owned room. Drafts remain unavailable to ordinary members.</p>}
      <div className="flex flex-col gap-3 border-t border-border pt-6 sm:flex-row sm:flex-wrap">
        {room ? <Button ref={saveRef} type="submit" value="save" className="min-h-11" disabled={pending}>{pending && <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}{pending ? "Saving changes…" : "Save changes"}</Button> : <>
          <Button ref={draftRef} type="submit" value="draft" className="min-h-11" disabled={pending}>{pending ? "Saving room…" : "Save as draft"}</Button>
          <Button ref={publishRef} type="submit" value="publish" variant="outline" className="min-h-11" disabled={pending}>Create and publish</Button>
        </>}
        <Button asChild variant="ghost" className="min-h-11"><Link href={cancelHref} prefetch={false}>Cancel</Link></Button>
      </div>
      <p role="status" className="sr-only">{pending ? "Saving room. Please wait." : ""}</p>
    </form>
    <AdminConfirmDialog open={confirmation !== null} onOpenChange={open => { if (!open) setConfirmation(null); }}
      title={confirmation === "publish" ? "Publish this new room?" : "Confirm room changes"}
      description={confirmation === "publish" ? "This room will become active immediately for eligible members, subject to its visibility and access settings. Private rooms remain private." : "These changes affect room privacy, participation or availability. Review their consequences before applying them."}
      confirmLabel={confirmation === "publish" ? "Create and publish" : "Apply changes"}
      returnFocusRef={confirmation === "publish" ? publishRef : saveRef}
      onConfirm={() => { confirmed.current = true; formRef.current?.requestSubmit(confirmation === "publish" ? publishRef.current : saveRef.current); }}>
      {confirmation === "edit" && <ul className="list-disc space-y-3 pl-5 text-sm leading-relaxed">{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
    </AdminConfirmDialog>
  </>;
}
