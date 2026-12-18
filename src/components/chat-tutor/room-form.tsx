"use client";

import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RoomConfirmDialog } from "@/components/chat-rooms/confirm-dialog";
import { RoomFormErrorSummary, RoomFormField } from "@/components/chat-rooms/form-fields";
import { controlClass, panelClass } from "@/components/chat-rooms/presentation";
import { isValidRoomExpiryInput, readRoomMutation, roomFormValues, significantRoomChanges, utcExpiryFromForm, type RoomFormField as FieldName, type RoomMutationError } from "@/components/chat-rooms/form-utils";
import type { TutorRoomDetail } from "@/lib/chat-rooms/tutor-types";
import { chatRoomLimits } from "@/lib/chat-rooms/validation";
import { publishLocalAuthInvalidation } from "@/components/realtime/auth-invalidation";
import { useChatTutorScope } from "./session-boundary";

const visibilityOptions = [
  { value: "private", title: "Private", description: "Hidden from general discovery. Membership requires an invitation and authorisation." },
  { value: "approval_required", title: "Approval required", description: "Eligible adults can discover the room. Membership needs your approval." },
  { value: "public", title: "Public", description: "Eligible adults can discover and join without individual approval. History still requires authorised membership." },
] as const;

const educationLevels = ["Primary", "Key Stage 3", "GCSE", "A-Level", "Undergraduate", "Postgraduate", "Adult learning", "Professional qualifications", "Other"];

export function TutorRoomForm({ room, requestId }: { room?: TutorRoomDetail; requestId?: string }) {
  const router = useRouter();
  const scope = useChatTutorScope();
  const [snapshot] = useState(() => ({
    values: roomFormValues(room, { defaultCapacity: chatRoomLimits.tutorDefaultCapacity, expiryPrecision: "milliseconds" }),
    expectedVersion: room?.version,
    originalExpiry: room?.expiresAt ?? null,
    requestId,
  }));
  const initial = snapshot.values;
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<RoomMutationError | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmation, setConfirmation] = useState<"publish" | "edit" | null>(null);
  const submitting = useRef(false);
  const confirmed = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const publishButton = useRef<HTMLButtonElement>(null);
  const warnings = room ? significantRoomChanges(initial, values, room.status) : [];
  const roomHref = room ? `/tutor/chat-rooms/${encodeURIComponent(room.id)}` : "/tutor/chat-rooms";

  function fieldProps(field: FieldName) {
    return {
      id: field,
      name: field,
      value: values[field],
      disabled: pending,
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setValues(current => ({ ...current, [field]: event.target.value })),
      "aria-invalid": Boolean(error?.fieldErrors?.[field]),
      "aria-describedby": `${field}-hint${error?.fieldErrors?.[field] ? ` ${field}-error` : ""}`,
      className: controlClass,
    };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const intent = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") ?? (room ? "save" : "draft");
    if (!isValidRoomExpiryInput(values.expiresAt)) {
      setError({ code: "INVALID_INPUT", message: "Check the expiry date and time.", fieldErrors: { expiresAt: "Enter a valid date and time in UTC, or leave it empty." } });
      return;
    }
    if (!confirmed.current && ((room && warnings.length > 0) || (!room && intent === "publish"))) {
      setConfirmation(room ? "edit" : "publish");
      return;
    }
    const confirmedSignificant = confirmed.current;
    confirmed.current = false;
    setConfirmation(null);
    const configuration = {
      ...values,
      maxMembers: Number(values.maxMembers),
      expiresAt: utcExpiryFromForm(values.expiresAt, room ? { canonical: snapshot.originalExpiry, displayed: initial.expiresAt } : undefined),
    };
    const patch = Object.fromEntries(Object.entries(configuration).filter(([field]) => values[field as FieldName] !== initial[field as FieldName]));
    if (room && Object.keys(patch).length === 0) {
      setError({ code: "INVALID_INPUT", message: "Change at least one setting before saving." });
      return;
    }
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(room ? `/api/tutor/chat-rooms/${encodeURIComponent(room.id)}` : "/api/tutor/chat-rooms", {
        method: room ? "PATCH" : "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Chat-Tutor-Scope": scope },
        body: JSON.stringify(room
          ? { expectedVersion: snapshot.expectedVersion, patch, ...(confirmedSignificant ? { confirmedSignificant: true } : {}) }
          : { requestId: snapshot.requestId, ...configuration, status: intent === "publish" ? "active" : "draft" }),
      });
      const result = await readRoomMutation(response);
      if (result.error || !result.room) {
        setError(result.error ?? { code: "UNAVAILABLE", message: "Your teaching room could not be saved. Please try again." });
        if ([401, 403, 404].includes(response.status)) publishLocalAuthInvalidation("revalidate");
        return;
      }
      router.push(`/tutor/chat-rooms/${encodeURIComponent(result.room.id)}?success=${room ? "updated" : "created"}`);
      router.refresh();
    } catch {
      setError({ code: "UNAVAILABLE", message: "Your teaching room could not be saved. Check your connection and try again. Your entries have been kept." });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <>
    <form ref={form} onSubmit={submit} noValidate aria-busy={pending} className="space-y-6">
      {error && <RoomFormErrorSummary error={error} conflictMessage="Review the latest settings before saving your changes. Your entries have been kept." reloadHref={room ? `${roomHref}/edit` : undefined} />}
      <section className={panelClass} aria-labelledby="teaching-room-details-heading">
        <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">A · Room details</p>
        <h2 id="teaching-room-details-heading" className="text-xl font-semibold">Give your room a clear purpose</h2>
        <div className="mt-6 space-y-5">
          <RoomFormField field="name" required hint={`${chatRoomLimits.nameMinimum}–${chatRoomLimits.nameMaximum} meaningful characters. A clear name helps your study group recognise the room.`} error={error?.fieldErrors?.name}>
            <input {...fieldProps("name")} required autoComplete="off" placeholder="e.g. GCSE Mathematics Revision" />
          </RoomFormField>
          <RoomFormField field="description" hint={`Up to ${chatRoomLimits.descriptionMaximum.toLocaleString("en-GB")} characters, in plain text. Eligible adults may see this description when the room is publicly discoverable.`} error={error?.fieldErrors?.description}>
            <textarea {...fieldProps("description")} rows={4} placeholder="e.g. A weekly revision group covering algebra, geometry and exam preparation." />
          </RoomFormField>
          <div className="grid gap-5 sm:grid-cols-2">
            <RoomFormField field="subject" hint={`Optional, up to ${chatRoomLimits.metadataMaximum} characters.`} error={error?.fieldErrors?.subject}>
              <input {...fieldProps("subject")} placeholder="e.g. Mathematics" />
            </RoomFormField>
            <RoomFormField field="educationLevel" hint="Choose a suggestion or enter your own. This describes learning level, not the age of participants." error={error?.fieldErrors?.educationLevel}>
              <input {...fieldProps("educationLevel")} list="teaching-room-education-levels" placeholder="e.g. GCSE" />
              <datalist id="teaching-room-education-levels">{educationLevels.map(level => <option key={level} value={level} />)}</datalist>
            </RoomFormField>
          </div>
        </div>
      </section>

      <section className={panelClass} aria-labelledby="teaching-room-access-heading">
        <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">B · Who can join</p>
        <h2 id="teaching-room-access-heading" className="text-xl font-semibold">Choose who your room is for</h2>
        <div className="mt-6 space-y-6">
          <fieldset id="visibility" tabIndex={-1} aria-describedby={`visibility-hint${error?.fieldErrors?.visibility ? " visibility-error" : ""}`} className="min-w-0 space-y-3">
            <legend className="mb-3 text-sm font-semibold">Visibility <span className="font-normal">(required)</span></legend>
            {visibilityOptions.map(option => <label key={option.value} className={`flex min-w-0 cursor-pointer items-start gap-3 rounded-lg border p-4 has-focus-visible:ring-2 has-focus-visible:ring-ring ${values.visibility === option.value ? "border-ink-navy bg-secondary/50" : "border-border"}`}>
              <input type="radio" name="visibility" value={option.value} checked={values.visibility === option.value} onChange={() => setValues(current => ({ ...current, visibility: option.value }))} disabled={pending} aria-describedby={error?.fieldErrors?.visibility ? "visibility-error" : undefined} className="mt-1 size-4 shrink-0 accent-ink-navy" />
              <span className="min-w-0"><span className="block text-sm font-semibold">{option.title}</span><span className="mt-1 block text-sm leading-relaxed text-muted-foreground">{option.description}</span></span>
            </label>)}
            <p id="visibility-hint" className="text-xs leading-relaxed text-muted-foreground">Invitations, membership approval and joining screens are planned for later updates. These settings do not add members or give non-members access to history.</p>
            {error?.fieldErrors?.visibility && <p id="visibility-error" className="text-sm font-medium text-destructive">{error.fieldErrors.visibility}</p>}
          </fieldset>
          <RoomFormField field="audience" required hint="Everyone must meet current adult eligibility rules. Your owner membership is retained for student- or guardian-only audiences. Supervised groups are not available." error={error?.fieldErrors?.audience}>
            <select {...fieldProps("audience")}>
              <option value="adults">Eligible adults</option>
              <option value="adult_students">Adult students</option>
              <option value="adult_guardians">Adult parents and guardians</option>
              <option value="verified_tutors">Verified adult tutors</option>
              {values.audience === "supervised" && <option value="supervised" disabled>Supervised groups — unavailable</option>}
            </select>
          </RoomFormField>
        </div>
      </section>

      <section className={panelClass} aria-labelledby="teaching-room-settings-heading">
        <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">C · Room settings</p>
        <h2 id="teaching-room-settings-heading" className="text-xl font-semibold">Set the room up for your group</h2>
        <div className="mt-6 space-y-5">
          <div className="grid gap-5 sm:grid-cols-2">
            <RoomFormField field="maxMembers" required hint={`Up to ${chatRoomLimits.tutorMaximumCapacity} members, including you. A capacity of 1 leaves no places for other members.`} error={error?.fieldErrors?.maxMembers}>
              <input {...fieldProps("maxMembers")} type="number" inputMode="numeric" min={1} max={chatRoomLimits.tutorMaximumCapacity} step={1} required />
            </RoomFormField>
            <RoomFormField field="postingMode" required hint="Only me creates an announcement-style room. Owner and moderators limits posting to you and authorised moderators. Reading still follows membership permissions." error={error?.fieldErrors?.postingMode}>
              <select {...fieldProps("postingMode")}>
                <option value="all_members">Everyone in the room</option>
                <option value="moderators_only">Owner and moderators</option>
                <option value="owner_only">Only me</option>
              </select>
            </RoomFormField>
          </div>
          <div className="max-w-lg">
            <RoomFormField field="expiresAt" hint="Optional. Enter UTC, which does not change for daylight saving. During British Summer Time, UTC is one hour behind UK local time. Leave empty for no expiry; leaving an existing value unchanged preserves its exact saved time." error={error?.fieldErrors?.expiresAt}>
              <input {...fieldProps("expiresAt")} type="datetime-local" step="any" />
            </RoomFormField>
          </div>
        </div>
      </section>

      <section className={panelClass} aria-labelledby="teaching-room-rules-heading">
        <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">D · Room rules</p>
        <h2 id="teaching-room-rules-heading" className="text-xl font-semibold">Share your expectations</h2>
        <div className="mt-6">
          <RoomFormField field="rules" hint={`Optional plain text, up to ${chatRoomLimits.rulesMaximum.toLocaleString("en-GB")} characters. Rules are only saved if you enter them.`} error={error?.fieldErrors?.rules}>
            <textarea {...fieldProps("rules")} rows={5} placeholder="Please be respectful, keep discussions relevant to the subject and avoid sharing personal contact information." />
          </RoomFormField>
        </div>
      </section>

      {!room && <p className="flex items-start gap-2 text-sm leading-relaxed text-muted-foreground"><ShieldCheck className="mt-0.5 size-5 shrink-0" aria-hidden="true" />You will own this room and take one membership place. Drafts remain unavailable to other members. Live group messaging is not available in this management screen.</p>}
      <div className="flex flex-col gap-3 border-t border-border pt-6 sm:flex-row sm:flex-wrap">
        <Button ref={saveButton} type="submit" value={room ? "save" : "draft"} className="min-h-11" disabled={pending}>{pending ? "Saving room…" : room ? "Save changes" : "Save as draft"}</Button>
        {!room && <Button ref={publishButton} type="submit" value="publish" variant="outline" className="min-h-11" disabled={pending}>Create and publish</Button>}
        <Button asChild variant="ghost" className="min-h-11"><Link href={roomHref} prefetch={false}>Cancel</Link></Button>
      </div>
      <p role="status" className="sr-only">{pending ? "Saving your teaching room. Please wait." : ""}</p>
    </form>
    <RoomConfirmDialog open={confirmation !== null} onOpenChange={open => { if (!open) setConfirmation(null); }}
      title={confirmation === "publish" ? "Publish this teaching room?" : "Confirm room changes"}
      description={confirmation === "publish" ? "The room will become active for eligible members, subject to its visibility and access rules. Private rooms remain private. Publishing does not enrol anyone." : "These settings affect privacy, participation or availability. Review their consequences before saving."}
      confirmLabel={confirmation === "publish" ? "Create and publish" : "Apply changes"}
      returnFocusRef={confirmation === "publish" ? publishButton : saveButton}
      onConfirm={() => {
        confirmed.current = true;
        form.current?.requestSubmit(confirmation === "publish" ? publishButton.current : saveButton.current);
      }}>
      {confirmation === "edit" && <ul className="list-disc space-y-3 pl-5 text-sm leading-relaxed">{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
    </RoomConfirmDialog>
  </>;
}
