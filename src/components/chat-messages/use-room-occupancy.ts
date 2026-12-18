"use client";

import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useRoomRealtime } from "../realtime/realtime-bindings";
import { createRoomOccupancyController, type RoomOccupancySource } from "./room-occupancy-controller";

export function useRoomOccupancy({ roomId, source, enabled, opened }: { roomId: string; source: RoomOccupancySource | null; enabled: boolean; opened: boolean }) {
  const realtime = useRoomRealtime();
  const { publishRoomVisibility, syncRoomVisibility, getRoomParticipants, subscribeEvent } = realtime;
  const [visible, setVisible] = useState(() => typeof document !== "undefined" && document.visibilityState !== "hidden");
  const [controller] = useState(() => createRoomOccupancyController({ publish: publishRoomVisibility, synchronise: syncRoomVisibility, participants: getRoomParticipants }));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const supported = typeof syncRoomVisibility === "function";
  const authorised = supported && enabled && visible && realtime.state.isConnected && source?.roomId === roomId && source.scope === realtime.scope;
  useLayoutEffect(() => { controller.port({ publish: publishRoomVisibility, synchronise: syncRoomVisibility, participants: getRoomParticipants }); }, [controller, publishRoomVisibility, syncRoomVisibility, getRoomParticipants]);
  useLayoutEffect(() => {
    controller.context(source?.roomId === roomId && source.scope === realtime.scope ? source : null, authorised, realtime.state.isReconnecting || realtime.state.isConnecting);
  }, [controller, source, roomId, realtime.scope, authorised, realtime.state.isReconnecting, realtime.state.isConnecting]);
  useLayoutEffect(() => { controller.open(opened && authorised); }, [controller, opened, authorised]);
  useEffect(() => {
    const cleanup = [subscribeEvent("chat:room:occupancy", value => controller.summary(value)), subscribeEvent("chat:room:occupancy-unavailable", value => controller.unavailable(value))];
    return () => { for (const remove of cleanup) remove(); };
  }, [controller, subscribeEvent]);
  useEffect(() => {
    const release = controller.retain();
    const visibility = () => { if (document.visibilityState === "hidden") controller.context(source, false); setVisible(document.visibilityState !== "hidden"); };
    const hide = () => { controller.context(source, false); setVisible(false); };
    const show = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", visibility); window.addEventListener("pagehide", hide); window.addEventListener("pageshow", show);
    return () => {
      document.removeEventListener("visibilitychange", visibility); window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", show);
      release();
    };
  }, [controller, source]);
  const expected = source ? JSON.stringify([source.scope, source.roomId, source.subscriptionId]) : "";
  const safe = authorised && snapshot.source === expected;
  return { ...snapshot, ...(safe ? {} : { summary: null, participants: [], nextCursor: null, loading: false,
    status: realtime.state.isConnecting || realtime.state.isReconnecting ? "reconnecting" as const : supported && enabled && visible && realtime.state.isConnected ? "checking" as const : "unavailable" as const }),
    next: controller.next, first: controller.first, retry: controller.retry };
}
