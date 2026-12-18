"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { ServerToClientEvents } from "../../../shared/realtime";
import type { RealtimeAuthentication, RealtimeController } from "../../lib/realtime/connection-controller";
import type { RealtimeConnectionState } from "../../lib/realtime/connection-state";
import type { RealtimeEventMap, RealtimeEventName } from "../../lib/realtime/client";
import type { PresencePublication } from "../../lib/realtime/client";
import type { AuthInvalidationAction } from "./auth-invalidation";
import type { RoomSubscriptionInput, RoomSubscriptionAcknowledgement } from "../../../shared/realtime/room-events";
import type { RoomOccupancyVisibility, RoomVisibilityAcknowledgement, RoomParticipantsInput, RoomParticipantsAcknowledgement } from "../../../shared/realtime/room-occupancy-events";
import { connectionState } from "../../lib/realtime/connection-state";
import type { RoomTypingInput } from "../../../shared/realtime/room-typing-events";

export type RealtimeProviderAuthentication = RealtimeAuthentication;
export type RealtimeProviderSnapshot = RealtimeConnectionState;

// A deliberately restricted bridge. React context never receives the socket,
// ticket, handshake or authenticated member/session identifiers.
export type RealtimeReactController<Events extends RealtimeEventMap<Events>> = Omit<RealtimeController<Events>, "dispose">;

type RealtimeFacade<Events extends RealtimeEventMap<Events>> = Pick<RealtimeReactController<Events>, "getSnapshot" | "subscribe" | "getScope" | "subscribeScope" | "subscribeEvent" | "reconnect" | "suspendForSignOut" | "recoverAfterSignOutFailure"> & {
  getServerSnapshot(): RealtimeProviderSnapshot;
  notifyAuthenticationChanged(): void;
  publishTyping(conversationId: string, isTyping: boolean): boolean;
  publishPresence(value: PresencePublication): boolean;
  subscribeRoom(value: RoomSubscriptionInput): Promise<RoomSubscriptionAcknowledgement | null>;
  unsubscribeRoom(value: RoomSubscriptionInput): boolean;
  publishRoomVisibility(value: RoomOccupancyVisibility): boolean;
  publishRoomTyping(value: RoomTypingInput, isTyping: boolean): boolean;
  syncRoomVisibility?: (value: RoomOccupancyVisibility) => Promise<RoomVisibilityAcknowledgement | null>;
  getRoomParticipants(value: RoomParticipantsInput): Promise<RoomParticipantsAcknowledgement | null>;
};
const unavailableRoomState = connectionState("disabled");
const noSubscription = () => () => undefined;
const noScope = () => 0;

export function createRealtimeBindings<Events extends RealtimeEventMap<Events>>() {
  const Context = createContext<RealtimeFacade<Events> | null>(null);

  function useFacade() {
    const value = useContext(Context);
    if (!value) throw new Error("Realtime hooks must be used inside RealtimeProvider.");
    return value;
  }

  function Provider({ controller, authentication, onAuthInvalidation, children }: { controller: RealtimeReactController<Events>; authentication: RealtimeProviderAuthentication; onAuthInvalidation?: (action: AuthInvalidationAction) => void; children?: ReactNode }) {
    const value = useMemo<RealtimeFacade<Events>>(() => ({
      getSnapshot: () => controller.getSnapshot(),
      getServerSnapshot: () => controller.getServerSnapshot?.() ?? controller.getSnapshot(),
      subscribe: (listener) => controller.subscribe(listener),
      getScope: () => controller.getScope(),
      subscribeScope: (listener) => controller.subscribeScope(listener),
      subscribeEvent: (event, listener) => controller.subscribeEvent(event, listener),
      reconnect: () => controller.reconnect(),
      suspendForSignOut() { controller.suspendForSignOut(); onAuthInvalidation?.("suspend"); },
      recoverAfterSignOutFailure() { onAuthInvalidation?.("revalidate"); return controller.recoverAfterSignOutFailure(); },
      notifyAuthenticationChanged: () => onAuthInvalidation?.("revalidate"),
      publishTyping: (conversationId, isTyping) => controller.publishTyping?.(conversationId, isTyping) === true,
      publishPresence: (value) => controller.publishPresence?.(value) === true,
      subscribeRoom: (value) => controller.subscribeRoom?.(value) ?? Promise.resolve(null),
      unsubscribeRoom: (value) => controller.unsubscribeRoom?.(value) === true,
      publishRoomVisibility: (value) => controller.publishRoomVisibility?.(value) === true,
      publishRoomTyping: (value, isTyping) => controller.publishRoomTyping?.(value, isTyping) === true,
      syncRoomVisibility: controller.syncRoomVisibility ? (value) => controller.syncRoomVisibility!(value) : undefined,
      getRoomParticipants: (value) => controller.getRoomParticipants?.(value) ?? Promise.resolve(null),
    }), [controller, onAuthInvalidation]);

    useEffect(() => {
      controller.start();
      return () => controller.stop();
    }, [controller]);

    const userId = authentication.status === "authenticated" ? authentication.userId : null;
    const sessionId = authentication.status === "authenticated" ? authentication.sessionId : null;
    const expiresAt = authentication.status === "authenticated" ? authentication.expiresAt : null;
    useLayoutEffect(() => {
      if (authentication.status === "authenticated") {
        controller.setAuthentication({ status: "authenticated", userId: userId!, sessionId: sessionId!, expiresAt: expiresAt! });
      } else {
        controller.setAuthentication({ status: authentication.status });
      }
    }, [controller, authentication.status, userId, sessionId, expiresAt]);

    return <Context.Provider value={value}>{children}</Context.Provider>;
  }

  function useRealtimeStatus(): RealtimeProviderSnapshot {
    const value = useFacade();
    return useSyncExternalStore(value.subscribe, value.getSnapshot, value.getServerSnapshot);
  }

  function useRealtime() {
    const value = useFacade();
    const isConnected = useSyncExternalStore(value.subscribe, () => value.getSnapshot().isConnected, () => false);
    return useMemo(() => ({ isConnected, reconnect: value.reconnect }), [isConnected, value.reconnect]);
  }

  function useRealtimeEvent<Event extends RealtimeEventName<Events>>(event: Event, listener: (...args: Parameters<Events[Event]>) => void): void {
    const value = useFacade();
    const scope = useSyncExternalStore(value.subscribeScope, value.getScope, () => 0);
    const currentListener = useRef(listener);
    useLayoutEffect(() => { currentListener.current = listener; }, [listener]);
    useEffect(() => value.subscribeEvent<Event>(event, (...args) => currentListener.current(...args)), [value, event, scope]);
  }

  function useRealtimeAuthLifecycle() {
    const value = useFacade();
    return useMemo(() => ({
      suspendForSignOut: value.suspendForSignOut,
      recoverAfterSignOutFailure: value.recoverAfterSignOutFailure,
      notifyAuthenticationChanged: value.notifyAuthenticationChanged,
    }), [value]);
  }

  function useTypingPublisher() {
    const value = useFacade();
    const scope = useSyncExternalStore(value.subscribeScope, value.getScope, () => 0);
    return useMemo(() => (conversationId: string, isTyping: boolean) => value.getScope() === scope && value.publishTyping(conversationId, isTyping), [value, scope]);
  }

  function usePresencePublisher() {
    const value = useFacade();
    const scope = useSyncExternalStore(value.subscribeScope, value.getScope, () => 0);
    return useMemo(() => (publication: PresencePublication) => value.getScope() === scope && value.publishPresence(publication), [value, scope]);
  }

  /** Optional so the HTTP workspace remains usable when realtime is disabled.
   * The facade exposes neither the socket nor authenticated identity/tickets. */
  function useRoomRealtime() {
    const value = useContext(Context);
    const state = useSyncExternalStore(value?.subscribe ?? noSubscription, value?.getSnapshot ?? (() => unavailableRoomState), value?.getServerSnapshot ?? (() => unavailableRoomState));
    const scope = useSyncExternalStore(value?.subscribeScope ?? noSubscription, value?.getScope ?? noScope, noScope);
    const bridge = useMemo(() => ({
      subscribeRoom: (input: RoomSubscriptionInput) => value && value.getScope() === scope ? value.subscribeRoom(input) : Promise.resolve(null),
      unsubscribeRoom: (input: RoomSubscriptionInput) => !!value && value.getScope() === scope && value.unsubscribeRoom(input),
      publishRoomVisibility: (input: RoomOccupancyVisibility) => !!value && value.getScope() === scope && value.publishRoomVisibility(input),
      publishRoomTyping: (input: RoomTypingInput, isTyping: boolean) => !!value && value.getScope() === scope && value.publishRoomTyping(input, isTyping),
      syncRoomVisibility: value?.syncRoomVisibility ? (input: RoomOccupancyVisibility) => value.getScope() === scope ? value.syncRoomVisibility!(input) : Promise.resolve(null) : undefined,
      getRoomParticipants: (input: RoomParticipantsInput) => value && value.getScope() === scope ? value.getRoomParticipants(input) : Promise.resolve(null),
      subscribeEvent<Event extends RealtimeEventName<Events>>(event: Event, listener: (...args: Parameters<Events[Event]>) => void) {
        return value && value.getScope() === scope ? value.subscribeEvent(event, listener) : () => undefined;
      },
    }), [value, scope]);
    return { ...bridge, state, scope };
  }

  return { Provider, useRealtime, useRealtimeStatus, useRealtimeEvent, useRealtimeAuthLifecycle, useTypingPublisher, usePresencePublisher, useRoomRealtime };
}

const bindings = createRealtimeBindings<ServerToClientEvents>();
export const RealtimeControllerProvider = bindings.Provider;
export const useRealtime = bindings.useRealtime;
export const useRealtimeStatus = bindings.useRealtimeStatus;
export const useRealtimeEvent = bindings.useRealtimeEvent;
export const useRealtimeAuthLifecycle = bindings.useRealtimeAuthLifecycle;
export const useTypingPublisher = bindings.useTypingPublisher;
export const usePresencePublisher = bindings.usePresencePublisher;
export const useRoomRealtime = bindings.useRoomRealtime;
