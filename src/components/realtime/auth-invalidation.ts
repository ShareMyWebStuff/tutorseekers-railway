export type AuthInvalidationAction = "suspend" | "revalidate";
export type AuthInvalidationChannel = { publish(action: AuthInvalidationAction): void; close(): void };

const channelName = "tutorseekers:auth-invalidation";
const storageKey = "tutorseekers:auth-invalidation";

function actionFromMessage(message: unknown): AuthInvalidationAction | null {
  if (!message || typeof message !== "object" || !("version" in message) || message.version !== 1 || !("action" in message)) return null;
  return message.action === "suspend" || message.action === "revalidate" ? message.action : null;
}

// This channel carries only an invalidation category. It never shares a member,
// session, cookie or ticket between tabs and owns no Socket.IO connection.
export function createAuthInvalidationChannel(onAction: (action: AuthInvalidationAction) => void): AuthInvalidationChannel {
  if (typeof window === "undefined") return { publish() {}, close() {} };
  let channel: BroadcastChannel | undefined;
  try { if (typeof BroadcastChannel !== "undefined") channel = new BroadcastChannel(channelName); }
  catch { /* Storage events remain available when BroadcastChannel is restricted. */ }

  const onMessage = (event: MessageEvent<unknown>) => {
    const action = actionFromMessage(event.data);
    if (action) onAction(action);
  };
  const onStorage = (event: StorageEvent) => {
    if (channel || event.key !== storageKey || !event.newValue) return;
    try {
      const action = actionFromMessage(JSON.parse(event.newValue) as unknown);
      if (action) onAction(action);
    } catch { /* Ignore malformed control signals from unrelated documents. */ }
  };
  channel?.addEventListener("message", onMessage);
  window.addEventListener("storage", onStorage);
  let closed = false;
  return {
    publish(action) {
      if (closed) return;
      if (channel) {
        try { channel.postMessage({ version: 1, action }); } catch { /* A restricted channel must not prevent authentication or sign-out. */ }
        return;
      }
      try {
        // The transient storage fallback contains no authentication information.
        window.localStorage.setItem(storageKey, JSON.stringify({ version: 1, action, nonce: Math.random() }));
        window.localStorage.removeItem(storageKey);
      } catch { /* Restricted storage must not prevent authentication or sign-out. */ }
    },
    close() {
      if (closed) return;
      closed = true;
      channel?.removeEventListener("message", onMessage);
      channel?.close();
      window.removeEventListener("storage", onStorage);
    },
  };
}
