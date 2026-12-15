"use client";

import { createContext, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { MessagingRecoveryController } from "../../lib/messaging/client/messaging-recovery-controller";

const Context = createContext<MessagingRecoveryController | null | undefined>(undefined);
const fallback = Object.freeze({ boundaryReady: true, status: "idle" as const, lastCompletedAt: null });
const unavailable = Object.freeze({ boundaryReady: false, status: "idle" as const, lastCompletedAt: null });
const snapshot = () => fallback;
const subscribe = () => () => undefined;

export function MessagingRecoveryProvider({ controller, children }: { controller: MessagingRecoveryController | null; children: ReactNode }) { return <Context.Provider value={controller}>{children}</Context.Provider>; }

export function useMessagingRecovery() {
  const controller = useContext(Context);
  const absentSnapshot = controller === null ? () => unavailable : snapshot;
  const state = useSyncExternalStore(controller?.subscribe ?? subscribe, controller?.getSnapshot ?? absentSnapshot, controller?.getServerSnapshot ?? absentSnapshot);
  const refresh = useCallback((settings: { full?: boolean; access?: boolean; reason?: "sequence-gap" } = {}) => controller?.invalidate(settings), [controller]);
  const registerWorkspace = useCallback((workspace: Parameters<MessagingRecoveryController["registerWorkspace"]>[0]) => controller?.registerWorkspace(workspace) ?? (() => undefined), [controller]);
  const waitForBoundary = useCallback((signal: AbortSignal) => controller ? controller.waitForBoundary(signal) : controller === undefined ? Promise.resolve() : Promise.reject(new DOMException("Authentication pending", "AbortError")), [controller]);
  return useMemo(() => ({ ...state, available: controller != null, refresh, registerWorkspace, waitForBoundary }), [controller, refresh, registerWorkspace, state, waitForBoundary]);
}
