"use client";

import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { isRoomChangedEvent, isRoomUnavailableEvent } from "../../../shared/realtime/room-events";
import { isRoomOccupancyUnavailableEvent } from "../../../shared/realtime/room-occupancy-events";
import { useRoomRealtime } from "../realtime/realtime-bindings";
import { subscribeLocalAuthInvalidation } from "../realtime/auth-invalidation";
import type { RoomOccupancySource } from "./room-occupancy-controller";
import { createRoomTypingController } from "./room-typing-controller";

export function useRoomTyping({ roomId, source, enabled, canPost, checking }: { roomId: string; source: RoomOccupancySource | null; enabled: boolean; canPost: boolean; checking?(): boolean }) {
  const realtime = useRoomRealtime();
  const { publishRoomTyping, subscribeEvent } = realtime;
  const [visible, setVisible] = useState(() => typeof document !== "undefined" && document.visibilityState !== "hidden");
  const [controller] = useState(() => createRoomTypingController({ publish: publishRoomTyping }));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const current = source?.roomId === roomId && source.scope === realtime.scope ? source : null;
  const readable = enabled && visible && realtime.state.isConnected && !!current;
  useLayoutEffect(() => { controller.port({ publish: publishRoomTyping }); }, [controller, publishRoomTyping]);
  useLayoutEffect(() => {
    const confirming = visible && realtime.state.isConnected && !!current && checking?.() === true;
    controller.context(current, readable, canPost, confirming);
  }, [controller, current, readable, canPost, checking, visible, realtime.state.isConnected]);
  useEffect(() => {
    const matches = (value: { roomId: string; subscriptionId: string }) => current && current.roomId === value.roomId && current.subscriptionId === value.subscriptionId;
    const cleanup = [
      subscribeEvent("chat:room:typing-changed", value => controller.receive(value, current)),
      subscribeEvent("chat:room:access-changed", value => { if (isRoomChangedEvent(value) && matches(value)) controller.invalidate(); }),
      subscribeEvent("chat:room:unavailable", value => { if (isRoomUnavailableEvent(value) && matches(value)) controller.invalidate(); }),
      subscribeEvent("chat:room:occupancy-unavailable", value => { if (isRoomOccupancyUnavailableEvent(value) && matches(value)) controller.invalidate(); }),
    ];
    return () => { for (const remove of cleanup) remove(); };
  }, [controller, current, subscribeEvent]);
  useEffect(() => {
    const release = controller.retain();
    const hide = () => { controller.suspend(); setVisible(false); };
    const visibility = () => { if (document.visibilityState === "hidden") hide(); else setVisible(true); };
    const show = () => setVisible(document.visibilityState !== "hidden");
    const unsubscribe = subscribeLocalAuthInvalidation(action => { if (action === "suspend") controller.suspend(); });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide); window.addEventListener("pageshow", show); window.addEventListener("blur", hide); window.addEventListener("focus", show);
    return () => {
      unsubscribe(); document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", show); window.removeEventListener("blur", hide); window.removeEventListener("focus", show);
      release();
    };
  }, [controller]);
  const expected = current ? JSON.stringify([current.scope, current.roomId, current.subscriptionId]) : "";
  const safe = readable && snapshot.source === expected;
  return { wording: safe ? snapshot.wording : "", announcement: safe ? snapshot.announcement : "", input: controller.input, stop: controller.stop };
}
