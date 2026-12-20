"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ManagedMemberAction, ManagedMemberActionCapability, ManagedMemberReasonCode } from "../../../shared/chat-room-member-management";
import type { MemberManagementController, MemberManagementState } from "../../lib/chat-rooms/client/member-management-controller";
import { Button } from "../ui/button";
import { ManagedMemberDetails, ManagedMemberRestrictionDetails } from "./presentation";

export const memberActionLabels: Record<ManagedMemberAction, string> = { remove: "Remove member", restrict: "Restrict member", ban: "Ban member", clear: "Clear restriction", reinstate: "Reinstate member" };
export const reasonLabels: Record<ManagedMemberReasonCode, string> = { harassment: "Harassment or bullying", abusive_behaviour: "Abusive behaviour", inappropriate_content: "Inappropriate content", spam: "Spam or advertising", disruptive_behaviour: "Disruptive behaviour", repeated_rule_violations: "Repeated rule violations", safeguarding_concern: "Safeguarding concern", administrative_correction: "Administrative correction", other: "Other" };
const authorityLabels = { room_moderator: "Room moderator", room_owner: "Room owner", platform_admin: "Platform administrator" };
function explanation(capability: ManagedMemberActionCapability) {
  if (capability.action === "remove") return "This member will lose access to this chat room and will not be able to rejoin until the applicable restriction has been cleared. Original messages and protected records are preserved.";
  if (capability.action === "restrict") return "This membership access restriction prevents reading, sending messages and participating in this room until the applicable restriction is cleared. This is separate from a posting-only mute.";
  if (capability.action === "ban") return "This member will be prevented from accessing or rejoining this chat room until an authorised manager lifts the ban. Their account, unrelated rooms and private messaging are unchanged.";
  if (capability.remainingRestrictions) return "This restriction can be cleared, but another active restriction will continue to prevent room access. Only the selected authority layer will be cleared.";
  return "The selected restriction will be cleared and membership restored only if the member is currently eligible and the room has capacity. A fresh admission will not restore old moderator powers or previous admission history.";
}

export function MemberModerationControls({ state, controller, canAct, saved }: {
  state: MemberManagementState; controller: MemberManagementController; canAct(): boolean; saved(): void;
}) {
  const [showRestrictions, setShowRestrictions] = useState(false), reviewId = useId();
  const actionTrigger = useRef<Readonly<{ element: HTMLButtonElement; token: string }> | null>(null), previousConfirmation = useRef(false), confirmHeading = useRef<HTMLHeadingElement>(null), detailsContainer = useRef<HTMLDivElement>(null);
  const form = state.confirmation;
  useLayoutEffect(() => {
    const previous = previousConfirmation.current;
    previousConfirmation.current = !!form;
    if (form && !previous) confirmHeading.current?.focus();
    else if (!form && previous && canAct()) {
      const stored = actionTrigger.current, current = stored?.element.isConnected ? stored.element
        : [...detailsContainer.current?.querySelectorAll<HTMLButtonElement>("[data-managed-action]") ?? []].find(button => button.dataset.managedAction === stored?.token);
      if (current) current.focus(); else detailsContainer.current?.focus();
    }
  }, [form, canAct]);
  if (!state.detail) return null;
  const choose = (capability: ManagedMemberActionCapability, element: HTMLButtonElement) => { if (canAct()) { actionTrigger.current = { element, token: capability.token }; controller.beginAction(capability); } };
  const count = form ? [...form.notes].length : 0;
  const valid = !!form?.reasonCode && !!form.confirmed && count <= 2000 && (form.reasonCode !== "other" || !!form.notes.trim());
  return form ? <form className="mt-5 space-y-5" aria-label="Confirm membership moderation" onSubmit={event => {
    event.preventDefault(); if (canAct()) void controller.confirmAction().then(success => { if (success) saved(); });
  }}>
    <h3 ref={confirmHeading} tabIndex={-1} className="text-lg font-semibold focus:outline-none">{state.detail.displayName}</h3>
    <p className="text-sm leading-relaxed">{explanation(form.capability)}</p>
    {form.capability.restrictionAuthority && <p className="text-sm">Selected restriction authority: {authorityLabels[form.capability.restrictionAuthority]}.</p>}
    <label className="block space-y-2 text-sm font-medium"><span>Moderation reason</span><select aria-label="Moderation reason" required disabled={state.actionPending} value={form.reasonCode} onChange={event => controller.updateAction({ reasonCode: event.target.value as ManagedMemberReasonCode | "" })} className="min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring"><option value="">Choose a reason</option>{state.review?.reasonCodes.map(code => <option key={code} value={code}>{reasonLabels[code]}</option>)}</select></label>
    <label className="block space-y-2 text-sm font-medium"><span>Additional information{form.reasonCode === "other" ? " (required)" : " (optional)"}</span><textarea aria-label="Additional information" required={form.reasonCode === "other"} maxLength={4000} rows={4} disabled={state.actionPending} value={form.notes} onChange={event => controller.updateAction({ notes: event.target.value })} className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-base focus-visible:outline-2 focus-visible:outline-ring" /><span className="block text-xs font-normal text-muted-foreground">Protected moderation information. Do not duplicate confidential reports or safeguarding evidence. {count}/2,000 characters.</span></label>
    {count > 2000 && <p role="alert" className="text-sm text-destructive">Additional information must contain at most 2,000 characters.</p>}
    <label className="flex min-h-11 items-start gap-3 text-sm"><input type="checkbox" required disabled={state.actionPending} checked={form.confirmed} onChange={event => controller.updateAction({ confirmed: event.target.checked })} className="mt-1 size-4 accent-primary focus-visible:outline-2 focus-visible:outline-ring" /><span>I confirm this membership action</span></label>
    {state.actionError && <p role="alert" className="rounded-lg border border-border p-3 text-sm">{state.actionError}</p>}
    <div className="flex flex-wrap justify-end gap-3"><Button type="button" variant="outline" className="min-h-11" disabled={state.actionPending} onClick={() => controller.cancelAction()}>Cancel moderation</Button><Button type="submit" variant={form.capability.action === "clear" || form.capability.action === "reinstate" ? "default" : "destructive"} className="min-h-11" disabled={!valid || state.actionPending}>{state.actionPending ? "Saving membership…" : memberActionLabels[form.capability.action]}</Button></div>
    {state.actionPending && <p role="status" aria-live="polite" className="text-sm">Saving this membership action. Please wait.</p>}
  </form> : <div ref={detailsContainer} tabIndex={-1} className="focus:outline-none">
    <ManagedMemberDetails detail={state.detail} showRestrictions={false} />
    {(state.detail.restrictions.length > 0 || state.detail.higherAuthorityRestriction) && <div className="mt-5 space-y-4"><Button type="button" variant="outline" className="min-h-11" aria-expanded={showRestrictions} aria-controls={reviewId} onClick={() => setShowRestrictions(value => !value)}>Review restrictions</Button><div id={reviewId} hidden={!showRestrictions}><ManagedMemberRestrictionDetails detail={state.detail} />{state.detail.higherAuthorityRestriction && <p className="mt-3 text-sm">A higher-authority restriction applies. Its confidential information is not available here.</p>}</div></div>}
    {state.review && state.review.actions.length > 0 && <section className="mt-5 space-y-3" aria-label="Authorised membership actions"><h3 className="font-semibold">Membership actions</h3><div className="flex flex-wrap gap-3">{state.review.actions.map(capability => <Button key={capability.token} data-managed-action={capability.token} type="button" variant={capability.action === "clear" || capability.action === "reinstate" ? "outline" : "destructive"} className="min-h-11" onClick={event => choose(capability, event.currentTarget)}>{memberActionLabels[capability.action]}{capability.restrictionAuthority && <span className="font-normal"> — {authorityLabels[capability.restrictionAuthority]}</span>}</Button>)}</div></section>}
    {state.notice && <p role="status" aria-live="polite" className="mt-5 rounded-lg border border-border p-3 text-sm">{state.notice}</p>}
  </div>;
}
