import { Check, CheckCheck, CircleAlert, Clock } from "lucide-react";
import type { MessagingReceiptStatus } from "../../../shared/messaging-receipts";

export function MessageReceiptStatus({ status, compact = false }: { status: MessagingReceiptStatus | "sending" | "failed" | "unconfirmed"; compact?: boolean }) {
  const label = { sending: "Sending", sent: "Sent", delivered: "Delivered", read: "Read", failed: "Message could not be sent", unconfirmed: "Message submission could not be confirmed" }[status];
  const Icon = status === "sending" ? Clock : status === "failed" || status === "unconfirmed" ? CircleAlert : status === "sent" ? Check : CheckCheck;
  return <span role="img" aria-label={label} title={label} data-message-status={status} className={`inline-flex shrink-0 items-center gap-1 text-[10px] ${status === "read" ? "text-blue-700" : "text-muted-foreground"}`}><Icon aria-hidden="true" className="size-3" /><span aria-hidden="true" className={compact ? "sr-only" : undefined}>{label}</span></span>;
}
