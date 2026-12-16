"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { authClient } from "../../lib/auth-client";
import { useRealtimeAuthLifecycle } from "../realtime/realtime-bindings";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import { createPushClient } from "../../lib/push/client/api";
import { createPushBrowser } from "../../lib/push/client/browser";
import { createPushController, type PushController } from "../../lib/push/client/controller";
import { registerPushAuthenticationCleanup } from "../../lib/push/client/auth-cleanup";

type Binding = Readonly<{ controller: PushController; userId: string }> | null;
const Context = createContext<Binding>(null);
export function PushNotificationsProvider({ children }: { children: ReactNode }) {
  const session = authClient.useSession();
  const lifecycle = useRealtimeAuthLifecycle();
  const denied = session.error?.status === 401 || session.error?.status === 403;
  const userId = denied ? undefined : session.data?.user.id;
  const sessionId = denied ? undefined : session.data?.session.id;
  const binding = useMemo<Binding>(() => userId && sessionId ? { userId, controller: createPushController({ api: createPushClient({ userId, sessionId }), browser: createPushBrowser(), onAuthenticationLost: lifecycle.notifyAuthenticationChanged }) } : null, [lifecycle.notifyAuthenticationChanged, sessionId, userId]);
  const previous = useRef<Binding>(null);
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = binding;
    if (old && old !== binding) void old.controller.suspend();
  }, [binding]);
  useLayoutEffect(() => {
    if (!binding) return;
    binding.controller.start();
    const unregister = registerPushAuthenticationCleanup(binding.controller.suspend);
    const dispose = subscribeLocalAuthInvalidation((action) => { if (action === "suspend") void binding.controller.suspend(); else void binding.controller.resume(); });
    return () => { unregister(); dispose(); binding.controller.dispose(); };
  }, [binding]);
  const anonymous = denied || !session.isPending && !session.isRefetching && !session.error && !session.data;
  useEffect(() => {
    if (!anonymous) return;
    let cancelled = false;
    const browser = createPushBrowser();
    void browser.inspect().then(async (actual) => {
      if (cancelled || !actual.owner) return;
      const cleared = await browser.clear(actual.owner);
      if (cleared.applied) await browser.unsubscribe(actual.subscription);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [anonymous]);
  useEffect(() => {
    if (!binding) return;
    const refresh = () => { if (document.visibilityState === "visible" && navigator.onLine) void binding.controller.refresh(); };
    const changed = (event: MessageEvent<unknown>) => { const value = event.data; if (value && typeof value === "object" && Object.keys(value).length === 2 && "version" in value && value.version === 1 && "type" in value && value.type === "push-owner-changed") void binding.controller.refresh(true); };
    window.addEventListener("focus", refresh); window.addEventListener("online", refresh); window.addEventListener("pageshow", refresh); document.addEventListener("visibilitychange", refresh);
    navigator.serviceWorker?.addEventListener("message", changed);
    return () => { window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh); window.removeEventListener("pageshow", refresh); document.removeEventListener("visibilitychange", refresh); navigator.serviceWorker?.removeEventListener("message", changed); };
  }, [binding]);
  const expiry = session.data?.session.expiresAt ? new Date(session.data.session.expiresAt).getTime() : null;
  useEffect(() => {
    if (!binding || expiry === null || !Number.isFinite(expiry)) return;
    const remaining = expiry - Date.now();
    const timer = setTimeout(() => { if (Date.now() >= expiry) void binding.controller.suspend(); }, Math.min(2_147_483_647, Math.max(0, remaining)));
    return () => clearTimeout(timer);
  }, [binding, expiry]);
  return <Context.Provider value={binding}>{children}</Context.Provider>;
}

export function PushControllerProvider({ controller, userId, children }: { controller: PushController; userId: string; children?: ReactNode }) { const value = useMemo(() => ({ controller, userId }), [controller, userId]); return <Context.Provider value={value}>{children}</Context.Provider>; }
const nothing = () => null;
const subscribe = () => () => undefined;
export function usePushNotifications(accountUserId: string) {
  const binding = useContext(Context);
  const controller = binding?.userId === accountUserId ? binding.controller : null;
  const state = useSyncExternalStore(controller?.subscribe ?? subscribe, controller?.getSnapshot ?? nothing, controller?.getServerSnapshot ?? nothing);
  return { controller, state };
}
