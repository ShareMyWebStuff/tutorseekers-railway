import { unreadBadge } from "../../lib/messaging/client/unread-count";

export function UnreadMessageBadge({ count }: { count: string | null }) {
  const badge = unreadBadge(count);
  return <span aria-hidden="true" className={`inline-flex h-5 w-7 shrink-0 items-center justify-center rounded-full px-1 text-[11px] font-semibold leading-none tabular-nums ${badge.positive ? "bg-ink-navy text-white" : "bg-ink-navy/8 text-ink-navy/75"}`}>{badge.text}</span>;
}
