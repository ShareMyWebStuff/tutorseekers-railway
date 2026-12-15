export function TypingIndicator({ wording }: { wording: string }) {
  return <div role="status" aria-label="Typing activity" aria-live="polite" aria-atomic="true" className="flex h-6 min-h-6 shrink-0 items-center gap-1.5 overflow-hidden bg-white px-4 text-[13px] text-muted-foreground sm:px-6">
    <span className="min-w-0 truncate">{wording}</span>
    {wording && <span aria-hidden="true" className="typing-dots flex shrink-0 items-center gap-0.5"><span /><span /><span /></span>}
  </div>;
}
