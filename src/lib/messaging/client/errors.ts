export class MessagingClientError extends Error {
  constructor(readonly status: number, readonly retryAfterMs = 0) {
    super(status === 429 ? "Please wait a moment before trying again." : status === 401 ? "Please sign in again to continue." : status === 403 || status === 404 ? "This conversation is no longer available." : status === 409 ? "This submission has changed. Please review your message and try again." : status === 400 || status === 413 ? "Check the recipient, subject and message, then try again." : "We could not complete your request. Please try again.");
    this.name = "MessagingClientError";
  }
}
export function isAbort(error: unknown): boolean { return error instanceof Error && error.name === "AbortError"; }
export const safeErrorMessage = (error: unknown): string => error instanceof MessagingClientError ? error.message : "We could not connect to TutorSeekers. Your draft has been kept. Please try again.";
export const unavailableError = (error: unknown): boolean => error instanceof MessagingClientError && (error.status === 403 || error.status === 404);
