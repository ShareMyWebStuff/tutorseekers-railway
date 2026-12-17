export const managementResponseHeaders = Object.freeze({
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
});

type ManagementRequestErrorCode = "FORBIDDEN" | "INVALID_INPUT" | "PAYLOAD_TOO_LARGE";

/** Transport validation only. Each caller independently establishes its role,
 * current session, ownership and operation authority after these checks. */
export class ManagementRequestError extends Error {
  constructor(readonly status: number, readonly code: ManagementRequestErrorCode) {
    super("The room management request is invalid.");
  }
}

export function assertManagementRequestOrigin(request: Request, method: "GET" | "POST" | "PATCH", trustedOrigins: readonly string[]): void {
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site"
    || origin !== null && !trustedOrigins.includes(origin)
    || method !== "GET" && origin === null) {
    throw new ManagementRequestError(403, "FORBIDDEN");
  }
  if (method !== "GET" && !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) {
    throw new ManagementRequestError(415, "INVALID_INPUT");
  }
}

export function managementSearchParameters(request: Request, allowed: readonly string[]): URLSearchParams {
  const values = new URL(request.url).searchParams;
  for (const key of values.keys()) {
    if (!allowed.includes(key) || values.getAll(key).length !== 1) {
      throw new ManagementRequestError(400, "INVALID_INPUT");
    }
  }
  return values;
}

/** Bounded UTF-8 JSON with a receive deadline. The limit covers both declared
 * and streamed bodies; an abort cancels the reader rather than waiting on it. */
export async function readManagementJson(request: Request): Promise<unknown> {
  const maximumBodyBytes = 65_536;
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && (!/^[0-9]+$/.test(declaredLength) || Number(declaredLength) > maximumBodyBytes)) {
    const tooLarge = Number(declaredLength) > maximumBodyBytes;
    throw new ManagementRequestError(tooLarge ? 413 : 400, tooLarge ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT");
  }
  if (!request.body) {
    throw new ManagementRequestError(400, "INVALID_INPUT");
  }
  const reader = request.body.getReader();
  let rejectCancellation: (error: ManagementRequestError) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
    rejectCancellation(new ManagementRequestError(400, "INVALID_INPUT"));
  };
  const timer = setTimeout(cancel, 5_000);
  request.signal.addEventListener("abort", cancel, { once: true });
  if (request.signal.aborted) cancel();
  const read = async () => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maximumBodyBytes) {
          void reader.cancel().catch(() => undefined);
          throw new ManagementRequestError(413, "PAYLOAD_TOO_LARGE");
        }
        chunks.push(next.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
      } catch {
        throw new ManagementRequestError(400, "INVALID_INPUT");
      }
    } finally {
      reader.releaseLock();
    }
  };
  try {
    return await Promise.race([read(), cancellation]);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", cancel);
  }
}
