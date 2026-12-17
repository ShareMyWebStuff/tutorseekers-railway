export default function TeachingRoomsLoading() {
  return <div className="mx-auto w-full min-w-0 max-w-7xl space-y-6 px-4 py-10 sm:px-8">
    <p role="status" className="text-sm text-muted-foreground">Loading your teaching rooms…</p>
    <div aria-hidden="true" className="space-y-4"><div className="h-9 w-2/3 max-w-md rounded-lg bg-muted" /><div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{[1, 2, 3, 4].map(item => <div key={item} className="h-24 rounded-xl bg-muted" />)}</div><div className="h-60 rounded-xl border border-border bg-card" /></div>
  </div>;
}
