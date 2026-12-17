import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, CheckCircle2, CircleAlert } from "lucide-react";
import type { RoomAudience, RoomPostingMode, RoomStatus, RoomVisibility } from "@/lib/chat-rooms/types";

export type RoomAvailability = "available" | "expired" | "owner_unavailable" | "unsupported_audience" | "draft" | "locked" | "archived" | "suspended";
export const statusLabels: Record<RoomStatus, string> = {
  draft: "Draft", active: "Active", locked: "Locked", archived: "Archived", suspended: "Suspended",
};
export const visibilityLabels: Record<RoomVisibility, string> = {
  public: "Public", approval_required: "Approval required", private: "Private",
};
export const audienceLabels: Record<RoomAudience, string> = {
  adults: "Eligible adults", verified_tutors: "Verified adult tutors", adult_students: "Adult students",
  adult_guardians: "Adult parents and guardians", supervised: "Supervised groups (unavailable)",
};
export const postingLabels: Record<RoomPostingMode, string> = {
  all_members: "All eligible active members", moderators_only: "Moderators only", owner_only: "Tutor owner only",
};
export const availabilityLabels: Record<RoomAvailability, string> = {
  available: "Available", expired: "Unavailable — expired", owner_unavailable: "Unavailable — tutor eligibility required",
  unsupported_audience: "Unavailable — unsupported audience", draft: "Unavailable — draft", locked: "Read only — locked",
  archived: "Closed — archived", suspended: "Unavailable — suspended",
};
export const controlClass = "min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-60 aria-invalid:border-destructive";
export const panelClass = "min-w-0 rounded-xl border border-border bg-card p-5 shadow-sm sm:p-7";
export const linkClass = "rounded-sm underline underline-offset-4 hover:decoration-2 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring";

export function RoomPage({ children }: { children: ReactNode }) {
  return <div className="mx-auto w-full min-w-0 max-w-7xl space-y-7 px-4 py-8 sm:px-8 sm:py-12">{children}</div>;
}

export function RoomBackLink({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href} prefetch={false} className="inline-flex min-h-11 items-center gap-2 rounded-md text-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"><ArrowLeft className="size-4" aria-hidden="true" />{children}</Link>;
}

export function StatusBadge({ status }: { status: RoomStatus }) {
  const colour = status === "active" ? "border-emerald-800/20 bg-emerald-50 text-emerald-950"
    : status === "suspended" ? "border-destructive/25 bg-destructive/5 text-destructive"
      : status === "locked" ? "border-amber-800/20 bg-amber-50 text-amber-950" : "border-border bg-muted text-foreground";
  return <span className={`inline-flex w-fit items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${colour}`}>{statusLabels[status]}</span>;
}

export function Availability({ value }: { value: RoomAvailability }) {
  const Icon = value === "available" ? CheckCircle2 : CircleAlert;
  return <span className="inline-flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground"><Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />{availabilityLabels[value]}</span>;
}

export function RoomDate({ value }: { value: string | null }) {
  if (!value) return <>No expiry</>;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return <>Date unavailable</>;
  return <time dateTime={value}>{new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(date)} UTC</time>;
}

export function RoomNotice({ children }: { children: ReactNode }) {
  return <div role="status" className="flex gap-3 rounded-xl border border-emerald-800/25 bg-emerald-50 p-4 text-sm text-emerald-950"><CheckCircle2 className="mt-0.5 size-5 shrink-0" aria-hidden="true" /><div className="min-w-0 break-words">{children}</div></div>;
}
