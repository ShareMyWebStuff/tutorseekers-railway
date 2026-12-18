"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRoomRealtime } from "@/components/realtime/realtime-bindings";
import { isRoomChangedEvent, isRoomUnavailableEvent, type RoomSubscriptionInput } from "../../../shared/realtime/room-events";
import type { RoomChatController } from "./controller";
import { createRoomLiveRefresh } from "./live-refresh";

type Options = {
  roomId: string; controller: RoomChatController; enabled: boolean; ready: boolean;
  canRefresh(): boolean;
  beforeUpdate(): boolean;
  accessChanged(): void;
  unavailable(confirmed: boolean): void;
};

export function useRealtimeRoomMessages(options: Options) {
  const realtime = useRoomRealtime();
  const [subscription, setSubscription] = useState<"pending" | "connected" | "unavailable">("pending");
  const latest = useRef(options);
  const wake = useRef<(() => void) | null>(null);
  useLayoutEffect(() => { latest.current = options; });
  const { subscribeRoom, unsubscribeRoom, subscribeEvent, scope, state } = realtime;

  useEffect(() => {
    if (!options.enabled || !state.isConnected) return;
    let stopped = false, subscribed = false, epoch = 0;
    const desired: RoomSubscriptionInput = { roomId: options.roomId, subscriptionId: crypto.randomUUID() };
    const matches = (value: { roomId: string; subscriptionId: string }) => value.roomId === desired.roomId && value.subscriptionId === desired.subscriptionId;
    const refresh = createRoomLiveRefresh(async () => {
      if (stopped || !subscribed) return false;
      const owner = latest.current;
      if (!owner.canRefresh()) return false;
      await owner.controller.reconcileLive(false, owner.beforeUpdate);
      if (stopped) return false;
      const snapshot = owner.controller.getSnapshot();
      if (snapshot.access === "ready") setSubscription("connected");
      return snapshot.access === "ready" && snapshot.hasMoreNewer && !snapshot.livePending;
    });
    wake.current = refresh.signal;
    // Register before subscribing: an event preceding the acknowledgement must
    // not fall into the initial-load/subscription gap.
    const cleanups = [
      subscribeEvent("chat:room:changed", value => { if (!stopped && isRoomChangedEvent(value) && matches(value)) { subscribed = true; refresh.signal(); } }),
      subscribeEvent("chat:room:access-changed", value => {
        if (stopped || !isRoomChangedEvent(value) || !matches(value)) return;
        subscribed = true; latest.current.accessChanged(); refresh.signal();
      }),
      subscribeEvent("chat:room:unavailable", value => {
        if (stopped || !isRoomUnavailableEvent(value) || !matches(value)) return;
        epoch++; subscribed = false; setSubscription("unavailable"); latest.current.unavailable(value.reason === "access");
      }),
    ];
    queueMicrotask(() => { if (!stopped) setSubscription("pending"); });
    const attempt = epoch;
    void subscribeRoom(desired).then(result => {
      if (stopped || attempt !== epoch) return;
      if (result?.ok && matches(result)) { subscribed = true; refresh.signal(); }
      else {
        // A revision fence may retire the original ACK while a newer current
        // signal has already proved this desired subscription and caught up.
        // Transport timeout is not a later authoritative access denial.
        if (result === null && subscribed) return;
        setSubscription("unavailable");
        if (result && !result.ok && ["NOT_AVAILABLE", "INVALID_INPUT"].includes(result.code)) latest.current.unavailable(true);
      }
    }).catch(() => { if (!stopped && attempt === epoch && !subscribed) setSubscription("unavailable"); });
    return () => {
      stopped = true; epoch++; refresh.stop();
      if (wake.current === refresh.signal) wake.current = null;
      for (const cleanup of cleanups) cleanup();
      unsubscribeRoom(desired);
    };
  }, [options.roomId, options.enabled, state.isConnected, state.connectedAt, scope, subscribeRoom, unsubscribeRoom, subscribeEvent]);

  useEffect(() => { if (options.ready) wake.current?.(); }, [options.ready]);

  if (state.isReconnecting || state.isConnecting) return "Reconnecting to chat…";
  if (state.isConnected && subscription === "connected") return "Live updates connected";
  return "Live updates are temporarily unavailable. You can still refresh messages.";
}
