"use client";

import { Button } from "@/components/ui/button";
import type { RejectedChatAttempt } from "./controller";

const explanations: Record<RejectedChatAttempt["kind"], string> = {
  "rate-limit": "Sending was paused. This text has not been sent automatically.",
  validation: "This text needs review before another submission.",
  conflict: "The request conflicted with a saved message. Check the history before sending again.",
  "posting-restricted": "Posting permission changed. This text is kept while you review the room's permissions.",
};

export function RejectedMessageRecovery({ attempts, limit, restore, copy, dismiss }: {
  attempts: readonly RejectedChatAttempt[];
  limit: number;
  restore(id: string): void;
  copy(id: string): void;
  dismiss(id: string): void;
}) {
  if (!attempts.length) return null;
  return <div role="group" aria-label="Rejected messages" aria-describedby="room-rejected-help" className="max-h-56 space-y-3 overflow-y-auto rounded-xl border border-border p-3">
    <h2 className="text-sm font-semibold">Rejected messages</h2>
    <p id="room-rejected-help" className="text-xs leading-relaxed text-muted-foreground">Your current draft is kept separately. Restore fills an empty editor or keeps identical text. If another draft is present, copy the rejected text or clear the editor yourself first. Nothing is sent automatically. Dismiss removes this local copy and does not delete a saved message.</p>
    {attempts.length >= limit && <p role="status" className="text-xs font-medium">You have {limit} rejected messages kept in this tab. Restore or dismiss one before sending another new message. Copying text keeps its recovery entry.</p>}
    {attempts.map((attempt, index) => <div key={attempt.id} role="group" aria-label={`Rejected message ${index + 1}`} className="space-y-2 rounded-lg border border-border p-3">
      <p className="text-xs text-muted-foreground">{explanations[attempt.kind]}</p>
      <p className="max-h-32 overflow-y-auto text-sm whitespace-pre-wrap select-text [overflow-wrap:anywhere]">{attempt.body}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className="min-h-11" onClick={() => restore(attempt.id)}>Restore text</Button>
        <Button type="button" variant="outline" className="min-h-11" onClick={() => copy(attempt.id)}>Copy text</Button>
        <Button type="button" variant="ghost" className="min-h-11" onClick={() => dismiss(attempt.id)}>Dismiss rejected text</Button>
      </div>
    </div>)}
  </div>;
}
