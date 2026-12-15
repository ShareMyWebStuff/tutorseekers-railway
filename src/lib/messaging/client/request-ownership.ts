export async function waitForOwnedPromise<Value>(promise: Promise<Value>, signal?: AbortSignal): Promise<Value> {
  if (!signal) return promise;
  let cancel!: () => void;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => { cancel = () => reject(new DOMException("Request cancelled", "AbortError")); if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true }); })]);
  } finally { signal.removeEventListener("abort", cancel); }
}
