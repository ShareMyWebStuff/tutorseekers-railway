"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ManagedPostingMuteCapability, PostingMuteAction, PostingMuteDuration } from "../../../shared/chat-room-posting-mutes";
import type { ManagedMemberReasonCode } from "../../../shared/chat-room-member-management";
import type { MemberManagementController, MemberManagementState } from "../../lib/chat-rooms/client/member-management-controller";
import { availablePostingMuteDurations, postingMuteDate, postingMuteDurationLabels, postingMuteLabel } from "../../lib/chat-rooms/client/posting-mutes";
import { Button } from "../ui/button";
import { reasonLabels } from "./actions";

export const postingActionLabels: Record<PostingMuteAction, string> = { mute: "Mute posting", extend: "Extend posting mute", revoke: "Unmute posting" };
const authorityLabels = { room_moderator: "Room moderator", room_owner: "Room owner", platform_admin: "Platform administrator" };
export function PostingModerationControls({ state, controller, canAct, saved }: { state: MemberManagementState; controller: MemberManagementController; canAct(): boolean; saved(): void }) {
  const [reviewing, setReviewing] = useState(false), reviewId = useId(), heading = useRef<HTMLHeadingElement>(null), container = useRef<HTMLDivElement>(null);
  const trigger = useRef<{ element: HTMLButtonElement; token: string } | null>(null), confirming = useRef(false), form = state.postingConfirmation;
  useLayoutEffect(() => {
    const was = confirming.current; confirming.current = !!form;
    if (form && !was) heading.current?.focus();
    else if (!form && was && canAct()) {
      const previous = trigger.current, current = previous?.element.isConnected ? previous.element : [...container.current?.querySelectorAll<HTMLButtonElement>("[data-posting-action]") ?? []].find(button => button.dataset.postingAction === previous?.token);
      if (current) current.focus(); else container.current?.focus();
    }
  }, [form, canAct]);
  const review = state.postingReview;
  if (!review || !state.detail) return null;
  const choose = (capability: ManagedPostingMuteCapability, element: HTMLButtonElement) => { if (canAct()) { trigger.current = { element, token: capability.token }; controller.beginPostingAction(capability); } };
  const count = form ? [...form.notes].length : 0, valid = !!form?.reasonCode && !!form.confirmed && count <= 2000 && (form.reasonCode !== "other" || !!form.notes.trim());
  return form ? <form aria-label="Confirm posting moderation" className="mt-5 space-y-5" onSubmit={event => { event.preventDefault(); if (canAct()) void controller.confirmPostingAction().then(success => { if (success) saved(); }); }}>
    <h3 ref={heading} tabIndex={-1} className="text-lg font-semibold focus:outline-none">{state.detail.displayName}</h3>
    <p className="text-sm">Room: {state.page?.room.name}</p>
    <p className="text-sm leading-relaxed">{form.capability.action === "revoke" ? "Only the selected posting restriction will be cleared. Posting remains unavailable if another mute or room policy applies. Membership access and notification preferences are unchanged."
      : "This member will still be able to read messages in this room, but will be unable to send messages or publish typing activity while a posting mute applies. Their membership and personal notification preferences are unchanged."}</p>
    {form.capability.authority && <p className="text-sm">Selected posting restriction: {authorityLabels[form.capability.authority]}.</p>}
    {form.capability.expiresAt !== undefined && <p className="text-sm">Current selected mute: {form.capability.expiresAt === null ? "Indefinite" : `until ${postingMuteDate(form.capability.expiresAt)}`}.</p>}
    {form.capability.action !== "revoke" && <label className="block space-y-2 text-sm font-medium"><span>Mute duration</span><select aria-label="Mute duration" required disabled={state.actionPending} value={form.duration} onChange={event => controller.updatePostingAction({ duration: event.target.value as PostingMuteDuration })} className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring">{availablePostingMuteDurations(review, form.capability).map(duration => <option key={duration} value={duration}>{postingMuteDurationLabels[duration]}</option>)}</select><span className="block text-xs font-normal text-muted-foreground">The server calculates this duration from now. Extending a mute must make it longer; it cannot silently shorten an existing mute.</span></label>}
    <label className="block space-y-2 text-sm font-medium"><span>Moderation reason</span><select aria-label="Moderation reason" required disabled={state.actionPending} value={form.reasonCode} onChange={event => controller.updatePostingAction({ reasonCode: event.target.value as ManagedMemberReasonCode | "" })} className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring"><option value="">Choose a reason</option>{review.reasonCodes.map(code => <option key={code} value={code}>{reasonLabels[code]}</option>)}</select></label>
    <label className="block space-y-2 text-sm font-medium"><span>Additional information{form.reasonCode === "other" ? " (required)" : " (optional)"}</span><textarea aria-label="Additional information" required={form.reasonCode === "other"} rows={4} maxLength={4000} disabled={state.actionPending} value={form.notes} onChange={event => controller.updatePostingAction({ notes: event.target.value })} className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-base focus-visible:outline-2 focus-visible:outline-ring" /><span className="block text-xs font-normal text-muted-foreground">Protected moderation information, unavailable to the participant. {count}/2,000 characters.</span></label>
    {count > 2000 && <p role="alert" className="text-sm text-destructive">Additional information must contain at most 2,000 characters.</p>}
    <label className="flex min-h-11 items-start gap-3 text-sm"><input type="checkbox" required disabled={state.actionPending} checked={form.confirmed} onChange={event => controller.updatePostingAction({ confirmed: event.target.checked })} className="mt-1 size-4 accent-primary focus-visible:outline-2 focus-visible:outline-ring" /><span>I confirm this posting action</span></label>
    {state.actionError && <p role="alert" className="rounded-lg border border-border p-3 text-sm">{state.actionError}</p>}
    <div className="flex flex-wrap justify-end gap-3"><Button type="button" variant="outline" className="min-h-11" disabled={state.actionPending} onClick={() => controller.cancelPostingAction()}>Cancel posting action</Button><Button type="submit" variant={form.capability.action === "revoke" ? "default" : "destructive"} className="min-h-11" disabled={!valid || state.actionPending}>{state.actionPending ? "Saving posting restriction…" : postingActionLabels[form.capability.action]}</Button></div>
    {state.actionPending && <p role="status" aria-live="polite" className="text-sm">Saving this posting action. Please wait.</p>}
  </form> : <section ref={container} tabIndex={-1} aria-label="Authorised posting restrictions" className="mt-5 space-y-3 focus:outline-none">
    <h3 className="font-semibold">Posting restrictions</h3><p className="text-sm">Posting: {postingMuteLabel(review.postingMute)}.</p>
    {(review.layers.length > 0 || review.higherAuthorityMute) && <><Button type="button" variant="outline" className="min-h-11" aria-expanded={reviewing} aria-controls={reviewId} onClick={() => setReviewing(value => !value)}>Review posting restrictions</Button><div id={reviewId} hidden={!reviewing} className="space-y-3">{review.layers.map(layer => <p key={layer.authority} className="rounded-lg border border-border p-3 text-sm">{authorityLabels[layer.authority]}: {layer.expiresAt === null ? "Muted indefinitely" : `Muted until ${postingMuteDate(layer.expiresAt)}`}.</p>)}{review.higherAuthorityMute && <p className="text-sm">A higher-authority posting mute applies. Its protected details are unavailable at your authority level.</p>}</div></>}
    <div className="flex flex-wrap gap-3">{review.actions.map(capability => <Button key={capability.token} data-posting-action={capability.token} type="button" variant={capability.action === "revoke" ? "outline" : "destructive"} className="min-h-11" onClick={event => choose(capability, event.currentTarget)}>{postingActionLabels[capability.action]}{capability.authority && <span className="font-normal"> — {authorityLabels[capability.authority]}</span>}</Button>)}</div>
  </section>;
}
