export default function ChatRoomsLoading() {
  return <div className="mx-auto w-full min-w-0 max-w-6xl space-y-6 px-4 py-10 sm:px-8"><p role="status" className="text-sm text-muted-foreground">Loading chat rooms…</p><div aria-hidden="true" className="space-y-6"><div className="h-10 w-2/3 max-w-sm rounded-xl bg-muted" /><div className="h-12 max-w-md rounded-xl bg-muted" /><div className="grid gap-5 md:grid-cols-2 lg:grid-cols-3">{[1, 2, 3].map(item => <div key={item} className="h-72 rounded-2xl border border-border bg-card" />)}</div></div></div>;
}
