import type { ReactNode } from "react";
import { ChevronDown, Search, SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { changeDirectoryQuery, clearDirectoryQuery } from "@/lib/chat-rooms/directory-validation";
import type { DirectoryFilterOptions, DirectoryQuery } from "@/lib/chat-rooms/directory-types";
import { directoryHref } from "./presentation";
import { DirectorySearchField } from "./search-field";

const controlClass = "min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";
export const directorySortLabels = { newest: "Newest first", oldest: "Oldest first", name_asc: "Room name A–Z", name_desc: "Room name Z–A" } as const;
const availabilityLabels = { available: "Spaces available", full: "Full", locked: "Locked" } as const;
const membershipLabels = { joined: "Joined", not_joined: "Not joined" } as const;
const visibilityLabels = { public: "Public", approval_required: "Approval required", private: "Private" } as const;
const linkClass = "rounded-sm text-sm font-medium underline underline-offset-4 hover:decoration-2 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring";

function FilterField({ label, name, children }: { label: string; name: string; children: ReactNode }) {
  return <div className="min-w-0 space-y-2"><label htmlFor={`directory-${name}`} className="text-sm font-medium">{label}</label>{children}</div>;
}

export function DirectorySearchControls({ query, options }: { query: DirectoryQuery; options: DirectoryFilterOptions }) {
  const tab = query.tab ?? "my-rooms";
  const filters = !!(query.subject || query.level || query.visibility || query.availability || query.membership);
  const criteria: { key: Exclude<keyof DirectoryQuery, "tab" | "cursor">; label: string }[] = [];
  if (query.q) criteria.push({ key: "q", label: `Search: ${query.q}` });
  if (query.subject) criteria.push({ key: "subject", label: `Subject: ${query.subject}` });
  if (query.level) criteria.push({ key: "level", label: `Education level: ${query.level}` });
  if (query.visibility) criteria.push({ key: "visibility", label: `Visibility: ${visibilityLabels[query.visibility]}` });
  if (query.availability) criteria.push({ key: "availability", label: `Availability: ${availabilityLabels[query.availability]}` });
  if (query.membership) criteria.push({ key: "membership", label: `Membership: ${membershipLabels[query.membership]}` });
  if (query.sort) criteria.push({ key: "sort", label: `Sort: ${directorySortLabels[query.sort]}` });
  return <section aria-label="Find rooms" className="space-y-4 rounded-2xl border border-border bg-secondary/35 p-4 sm:p-5">
    <form action="/chat-rooms" method="get" aria-label="Search and filter rooms" className="space-y-5">
      <input type="hidden" name="tab" value={tab} />
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start">
        <DirectorySearchField value={query.q ?? ""} />
        <Button type="submit" className="min-h-12 gap-2 sm:mt-7"><Search className="size-4" aria-hidden="true" />Search</Button>
      </div>
      <div className="grid min-w-0 gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="min-w-0 space-y-2 sm:max-w-xs"><label htmlFor="directory-sort" className="text-sm font-semibold">Sort by</label><select id="directory-sort" name="sort" defaultValue={query.sort ?? ""} className={controlClass}><option value="">Default order</option>{Object.entries(directorySortLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
        <a href={directoryHref(clearDirectoryQuery(query))} className={`${linkClass} flex min-h-11 w-fit items-center`}>Clear all</a>
      </div>
      <details open={filters} className="group rounded-xl border border-border bg-background/70">
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"><span className="flex items-center gap-2"><SlidersHorizontal className="size-4" aria-hidden="true" />Filters{filters && <span className="text-xs font-normal text-muted-foreground">Applied</span>}</span><ChevronDown className="size-4 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
        <div className="space-y-4 border-t border-border p-4">
          <div className="grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <FilterField label="Subject" name="subject"><input id="directory-subject" name="subject" list="directory-subject-options" defaultValue={query.subject ?? ""} placeholder="All subjects" maxLength={1000} className={controlClass} aria-describedby="directory-metadata-hint" /><datalist id="directory-subject-options">{options.subjects.map(value => <option key={value} value={value} />)}</datalist></FilterField>
            <FilterField label="Education level" name="level"><input id="directory-level" name="level" list="directory-level-options" defaultValue={query.level ?? ""} placeholder="All education levels" maxLength={1000} className={controlClass} aria-describedby="directory-metadata-hint" /><datalist id="directory-level-options">{options.levels.map(value => <option key={value} value={value} />)}</datalist></FilterField>
            <FilterField label="Visibility" name="visibility"><select id="directory-visibility" name="visibility" defaultValue={query.visibility ?? ""} className={controlClass}><option value="">All permitted visibility types</option><option value="public">Public</option><option value="approval_required">Approval required</option>{tab === "my-rooms" && <option value="private">Private</option>}</select></FilterField>
            <FilterField label="Availability" name="availability"><select id="directory-availability" name="availability" defaultValue={query.availability ?? ""} className={controlClass}><option value="">All availability</option>{Object.entries(availabilityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></FilterField>
            {tab !== "my-rooms" && <FilterField label="Membership" name="membership"><select id="directory-membership" name="membership" defaultValue={query.membership ?? ""} className={controlClass}><option value="">All memberships</option>{Object.entries(membershipLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></FilterField>}
          </div>
          <p id="directory-metadata-hint" className="text-xs leading-relaxed text-muted-foreground">Choose a suggestion or type a subject or education level. {options.subjectsTruncated || options.levelsTruncated ? "Suggestions show up to 50 values per field; you can type another value to search all rooms you can access." : "Suggestions come only from rooms available to you in this section."}</p>
          <div className="flex flex-wrap items-center gap-4"><Button type="submit" className="min-h-11">Apply filters</Button><a href={directoryHref(clearDirectoryQuery(query))} className={`${linkClass} flex min-h-11 items-center`}>Clear all</a></div>
          <p className="text-xs text-muted-foreground">Spaces available does not imply automatic membership approval.</p>
        </div>
      </details>
    </form>
    {criteria.length > 0 && <div className="space-y-2" aria-label="Applied search and filters"><p className="text-xs font-semibold text-muted-foreground">Applied search and filters</p><ul className="flex min-w-0 flex-wrap gap-2">{criteria.map(({ key, label }) => <li key={key} className="min-w-0 max-w-full"><a href={directoryHref(changeDirectoryQuery(query, { [key]: undefined }))} aria-label={`Remove ${label}`} className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-full border border-border bg-background px-3 py-2 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"><span className="min-w-0 break-words [overflow-wrap:anywhere]">{label}</span><X className="size-3.5 shrink-0" aria-hidden="true" /></a></li>)}</ul></div>}
  </section>;
}
