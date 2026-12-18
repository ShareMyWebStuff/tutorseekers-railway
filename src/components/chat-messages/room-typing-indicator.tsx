export function RoomTypingIndicator({ wording, announcement }: { wording: string; announcement: string }) {
  return <div role="status" aria-label="Room typing activity" aria-live="polite" aria-atomic="true" className="flex h-6 min-h-6 min-w-0 shrink-0 items-center gap-1.5 overflow-hidden text-xs text-muted-foreground">
    <span aria-hidden="true" className="min-w-0 truncate">{wording}</span>
    <span className="sr-only">{announcement}</span>
    {wording && <span aria-hidden="true" className="typing-dots flex shrink-0 items-center gap-0.5"><span /><span /><span /></span>}
  </div>;
}
