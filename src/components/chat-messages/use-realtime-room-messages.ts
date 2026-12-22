"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {isRoomUnreadChangedEvent} from "../../../shared/realtime/room-unread-events";
import { useRoomRealtime } from "@/components/realtime/realtime-bindings";
import { isRoomChangedEvent, isRoomUnavailableEvent, type RoomSubscriptionInput } from "../../../shared/realtime/room-events";
import type { RoomChatController } from "./controller";
import { createRoomLiveRefresh } from "./live-refresh";
import type { RoomOccupancySource } from "./room-occupancy-controller";
import { isRoomMessageModerated } from "../../../shared/realtime/room-moderation-events";

type Options = {
  contentChanged?(reset:boolean):void;
  mentionsChanged?():boolean;
  roomId: string; controller: RoomChatController; enabled: boolean; ready: boolean;
  canRefresh(): boolean;
  beforeUpdate(): boolean;
  accessChanged(): void;
  unavailable(confirmed: boolean): void;
  subscriptionChanged?(source: RoomOccupancySource | null): void;
  messageModerated?(messageId:string,revision?:string,removed?:boolean): void;
};

export function useRealtimeRoomMessages(options: Options) {
  const realtime = useRoomRealtime();
  const [subscription, setSubscription] = useState<"pending" | "connected" | "unavailable">("pending");
  const latest = useRef(options);
  const wake = useRef<(() => void) | null>(null);
  useLayoutEffect(() => { latest.current = options; });
  const { subscribeRoom, unsubscribeRoom, subscribeEvent, scope, state } = realtime;

  // Retire a replaced subscription before paint. A setup that never acquired
  // a source (including the Strict Mode rehearsal) has nothing to retire.
  useLayoutEffect(() => {
    if (!options.enabled || !state.isConnected) return;
    const controller = options.controller;
    let stopped = false, subscribed = false, epoch = 0, retries = 0, requesting = false, pendingRetry = false, sourceAnnounced = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelRetry = () => { if (retryTimer) clearTimeout(retryTimer); retryTimer = undefined; pendingRetry = false; };
    const desired: RoomSubscriptionInput = { roomId: options.roomId, subscriptionId: crypto.randomUUID() };
    const matches = (value: { roomId: string; subscriptionId: string }) => value.roomId === desired.roomId && value.subscriptionId === desired.subscriptionId;
    let pendingContent=false;
    const refresh = createRoomLiveRefresh(async () => {
      if (stopped || !subscribed) return false;
      const owner = latest.current;
      if (!owner.canRefresh()) return false;
      if(pendingContent){pendingContent=false;owner.contentChanged?.(false);}
      await owner.controller.reconcileLive(false, owner.beforeUpdate);
      if (stopped) return false;
      const snapshot = owner.controller.getSnapshot();
      if (snapshot.access === "ready") setSubscription("connected");
      // The controller owns continuation after the actual response, including
      // work deferred by pacing. This coordinator only coalesces new signals.
      return false;
    });
    const retry = () => {
      if (stopped || subscribed || retryTimer || retries >= 5) return;
      retryTimer = setTimeout(() => { retryTimer = undefined; if (requesting) pendingRetry = true; else attemptSubscription(); }, 1_000 * 2 ** retries++);
    };
    const connected = () => {
      subscribed = true; retries = 0; cancelRetry();
      if (!sourceAnnounced) {
        sourceAnnounced = true;
        controller.subscriptionChanged(true);
        latest.current.subscriptionChanged?.({ ...desired, scope });
      }
      refresh.signal();
    };
    const retireSource = () => {
      subscribed = false;
      if (!sourceAnnounced) return;
      sourceAnnounced = false;
      latest.current.subscriptionChanged?.(null);
      controller.subscriptionChanged(false);
    };
    const wakeSubscription = () => {
      if (subscribed) refresh.signal();
      else if (!requesting && !retryTimer) { retries = 0; attemptSubscription(); }
    };
    wake.current = wakeSubscription;
    // Register before subscribing: an event preceding the acknowledgement must
    // not fall into the initial-load/subscription gap.
    const cleanups = [
      subscribeEvent("chat:content-changed",value=>{
        if(stopped||!isRoomUnreadChangedEvent(value))return;
        if(value.reset){pendingContent=false;latest.current.contentChanged?.(true);}
        else pendingContent=true;
        if(subscribed)refresh.signal();
      }),
      subscribeEvent("chat:room:mentions-reset",value=>{
        if(stopped||!isRoomChangedEvent(value)||!matches(value))return;
        if (latest.current.mentionsChanged?.() ?? controller.retireMentions()) connected();
      }),
      subscribeEvent("chat:room:changed", value => { if (!stopped && isRoomChangedEvent(value) && matches(value)) connected(); }),
      subscribeEvent("chat:room-message-moderated", value => {
        if (stopped || !isRoomMessageModerated(value) || !matches(value)) return;
        latest.current.beforeUpdate();
        latest.current.messageModerated?.(value.messageId,value.revision,value.removed);
        latest.current.controller.moderated(value);
        connected();
      }),
      subscribeEvent("chat:room:access-changed", value => {
        if (stopped || !isRoomChangedEvent(value) || !matches(value)) return;
        connected(); latest.current.accessChanged();
      }),
      subscribeEvent("chat:room:unavailable", value => {
        if (stopped || !isRoomUnavailableEvent(value) || !matches(value)) return;
        epoch++; retireSource(); setSubscription("unavailable"); latest.current.unavailable(value.reason === "access");
        if (value.reason === "access") cancelRetry(); else retry();
      }),
    ];
    queueMicrotask(() => { if (!stopped) setSubscription("pending"); });
    function attemptSubscription() {
      if (stopped || requesting) return;
      requesting = true;
      const attempt = epoch;
      void subscribeRoom(desired).then(result => {
        if (stopped || attempt !== epoch) return;
        if (result?.ok && matches(result)) connected();
        else {
          // An ACK timeout cannot downgrade a newer authorised room hint.
          if (result === null && subscribed) return;
          setSubscription("unavailable");
          if (result && !result.ok && result.code === "NOT_AVAILABLE") { cancelRetry(); latest.current.unavailable(true); }
          else {
            if (retries === 0) latest.current.unavailable(false);
            if (!result || !result.ok && result.code !== "INVALID_INPUT") retry();
          }
        }
      }).catch(() => { if (!stopped && attempt === epoch && !subscribed) { setSubscription("unavailable"); retry(); } })
        .finally(() => { requesting = false; if (pendingRetry) { pendingRetry = false; attemptSubscription(); } });
    }
    attemptSubscription();
    const foreground = () => { if (document.visibilityState !== "hidden") wakeSubscription(); };
    window.addEventListener("focus", foreground);
    return () => {
      stopped = true; epoch++; refresh.stop(); cancelRetry();
      retireSource();
      window.removeEventListener("focus", foreground);
      if (wake.current === wakeSubscription) wake.current = null;
      for (const cleanup of cleanups) cleanup();
      unsubscribeRoom(desired);
    };
  }, [options.roomId, options.controller, options.enabled, state.isConnected, state.connectedAt, scope, subscribeRoom, unsubscribeRoom, subscribeEvent]);

  useEffect(() => { if (options.ready) wake.current?.(); }, [options.ready]);

  if (state.isReconnecting || state.isConnecting) return "Reconnecting to chat…";
  if (state.isConnected && subscription === "connected") return "Live updates connected";
  return "Live updates are temporarily unavailable. You can still refresh messages.";
}
