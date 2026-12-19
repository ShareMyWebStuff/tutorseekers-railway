import type { ManagedMemberQuery } from "../../../shared/chat-room-member-management";
import { Button } from "../ui/button";
import { memberRoleLabels, memberStatusLabels } from "./presentation";

const field = "min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
export function MemberManagementFilters({ filters, change, apply, clear, refresh, available, loading }: {
  filters: ManagedMemberQuery; change(value: ManagedMemberQuery): void; apply(): void; clear(): void; refresh(): void; available: boolean; loading: boolean;
}) {
  return <form className="grid min-w-0 gap-4 rounded-xl border border-border bg-card p-4 sm:grid-cols-2 lg:grid-cols-4" onSubmit={event => { event.preventDefault(); apply(); }} aria-label="Member filters">
    <label className="min-w-0 space-y-1 text-sm font-medium sm:col-span-2"><span>Search members</span><input type="search" aria-label="Search members" autoComplete="off" maxLength={100} value={filters.search ?? ""} onChange={event => change({ ...filters, search: event.target.value })} className={field} /><span className="block text-xs font-normal text-muted-foreground">Search approved display names in this room. Apply filters to search.</span></label>
    <label className="min-w-0 space-y-1 text-sm font-medium"><span>Membership status</span><select aria-label="Membership status" className={field} value={filters.status ?? ""} onChange={event => change({ ...filters, status: event.target.value as ManagedMemberQuery["status"] || undefined })}><option value="">All statuses</option>{Object.entries(memberStatusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
    <label className="min-w-0 space-y-1 text-sm font-medium"><span>Room role</span><select aria-label="Room role" className={field} value={filters.role ?? ""} onChange={event => change({ ...filters, role: event.target.value as ManagedMemberQuery["role"] || undefined })}><option value="">All roles</option>{Object.entries(memberRoleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
    <label className="min-w-0 space-y-1 text-sm font-medium sm:col-span-2"><span>Sort members</span><select aria-label="Sort members" className={field} value={filters.sort ?? "name_asc"} onChange={event => change({ ...filters, sort: event.target.value as ManagedMemberQuery["sort"] })}><option value="name_asc">Display name Aâ€“Z</option><option value="name_desc">Display name Zâ€“A</option><option value="newest">Most recently joined</option><option value="oldest">Earliest joined</option></select></label>
    <div className="flex flex-wrap items-end gap-2 sm:col-span-2"><Button type="submit" className="min-h-11" disabled={!available}>Apply filters</Button><Button type="button" variant="outline" className="min-h-11" disabled={!available} onClick={clear}>Clear filters</Button><Button type="button" variant="outline" className="min-h-11" disabled={!available || loading} data-member-refresh onClick={refresh}>Refresh members</Button></div>
  </form>;
}
