import { MessagingClientError } from "./errors";

export function submissionFailure(error: unknown) {
  const uncertain = !(error instanceof MessagingClientError) || error.status >= 500;
  return uncertain
    ? { status: "unconfirmed" as const, label: "Message submission could not be confirmed. Your draft has been kept. Check the conversation before using Send reply to retry." }
    : { status: "failed" as const, label: "Message could not be sent." };
}
