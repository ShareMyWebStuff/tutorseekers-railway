"use client";

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { useChatUnread, useRoomUnreadCount } from "../chat-unread/unread-provider";
import { useRoomRealtime } from "../realtime/realtime-bindings";
import { isRoomUnreadChangedEvent } from "../../../shared/realtime/room-unread-events";
import type { RoomChatController } from "./controller";
import { visibleRoomUnreadPrefix, type RoomUnreadController } from "./room-unread-controller";

type Options = Readonly<{
  roomId: string;
  controller: RoomUnreadController; chat: RoomChatController; ready: boolean;
  history: RefObject<HTMLDivElement | null>; workspace: RefObject<HTMLDivElement | null>;
  denied(): void;
}>;

/** Read evidence is scoped to the mounted authorised conversation. An observer
 * alone cannot mark anything: foreground, actual focus and a visible rendered
 * peer prefix are checked again when the observation is consumed. */
export function useRoomUnreadProgress(options: Options) {
  const state = useSyncExternalStore(options.controller.subscribe, options.controller.getSnapshot, options.controller.getServerSnapshot);
  const latest = useRef(options), seen = useRef(new Set<string>()), mounted = useRef({ epoch: 0 }), priorWrites = useRef(0);
  const global = useChatUnread(), realtime = useRoomRealtime();
  const { subscribeEvent, scope } = realtime;
  const roomCount = useRoomUnreadCount(options.roomId);
  useLayoutEffect(() => { latest.current = options; });
  const refreshGlobal = useRef(global.refresh);
  useLayoutEffect(() => { refreshGlobal.current = global.refresh; }, [global.refresh]);

  useEffect(() => {
    if (state.denied) latest.current.denied();
    if (state.writes !== priorWrites.current) { priorWrites.current = state.writes; refreshGlobal.current(); }
  }, [state.denied, state.writes]);

  useLayoutEffect(() => {
    if (!options.ready) { seen.current.clear(); options.controller.setReadEligibility(() => false); options.controller.pause(); }
  }, [options.controller, options.ready]);

  useEffect(() => {
    const lifecycle = mounted.current, epoch = ++lifecycle.epoch;
    return () => { queueMicrotask(() => { if (lifecycle.epoch === epoch) options.controller.stop(); }); };
  }, [options.controller]);

  useEffect(() => {
    const current = () => latest.current.ready && document.visibilityState === "visible";
    const recover = () => { if (current()) void options.controller.load(); };
    const unsubscribe = subscribeEvent("chat:unread-changed", value => {
      if (!isRoomUnreadChangedEvent(value)) return;
      if (value.reset) { seen.current.clear(); options.controller.clear(); recover(); }
      else if (current()) options.controller.signal();
    });
    window.addEventListener("online", recover);
    return () => { unsubscribe(); window.removeEventListener("online", recover); };
  }, [options.controller, subscribeEvent, scope]);

  useEffect(() => {
    if (options.ready) void options.controller.load();
  }, [options.controller, options.ready, realtime.state.isConnected, realtime.state.connectedAt]);

  useEffect(() => {
    if (options.ready && roomCount !== null && roomCount !== options.controller.getSnapshot().unread?.count) options.controller.signal();
  }, [options.controller, options.ready, roomCount]);

  const messages = options.chat.getSnapshot().messages;
  useEffect(() => {
    const history = options.history.current, workspace = options.workspace.current;
    // Browsers without intersection support retain explicit mark-all and
    // unread navigation. Missing visibility evidence never clears a backlog.
    if (!options.ready || !history || !workspace || typeof IntersectionObserver === "undefined") return;
    const canonical = new Set(messages.map(message => message.id));
    seen.current = new Set([...seen.current].filter(id => canonical.has(id)));
    const visibleStyle = (element: Element) => {
      const style = window.getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && style.opacity !== "0";
    };
    const presented = () => {
      const rectangle = history.getBoundingClientRect();
      if (rectangle.height <= 0 || rectangle.width <= 0 || rectangle.top >= window.innerHeight || rectangle.bottom <= 0 || rectangle.left >= window.innerWidth || rectangle.right <= 0) return false;
      for (let ancestor: Element | null = history; ancestor; ancestor = ancestor.parentElement) if (!visibleStyle(ancestor)) return false;
      return true;
    };
    const active = () => {
      const owner = latest.current;
      return owner.ready && owner.chat.getSnapshot().access === "ready" && !owner.chat.getSnapshot().historyLoading
        && document.visibilityState === "visible" && document.hasFocus()
        && !!document.activeElement && workspace.contains(document.activeElement) && !workspace.hidden && !workspace.inert && presented();
    };
    options.controller.setReadEligibility(active);
    const observe = () => {
      if (!active()) return;
      const rectangle = history.getBoundingClientRect();
      const bounds = { top: Math.max(0, rectangle.top), bottom: Math.min(window.innerHeight, rectangle.bottom), left: Math.max(0, rectangle.left), right: Math.min(window.innerWidth, rectangle.right) };
      const visibleHeight = bounds.bottom - bounds.top;
      if (visibleHeight <= 0 || bounds.right <= bounds.left || !visibleStyle(history)) return;
      for (let ancestor: Element | null = workspace; ancestor; ancestor = ancestor.parentElement) if (!visibleStyle(ancestor)) return;
      for (const article of history.querySelectorAll<HTMLElement>('article[data-message-id][data-own="false"]')) {
        const id = article.dataset.messageId, rectangle = article.getBoundingClientRect();
        if (!id || !canonical.has(id) || rectangle.height <= 0 || rectangle.width <= 0 || !visibleStyle(article)) continue;
        const visible = Math.max(0, Math.min(rectangle.bottom, bounds.bottom) - Math.max(rectangle.top, bounds.top));
        if (visible >= Math.min(rectangle.height, visibleHeight) * .6 && rectangle.right > bounds.left && rectangle.left < bounds.right) seen.current.add(id);
      }
      const unread = options.controller.getSnapshot().unread;
      options.controller.observe(visibleRoomUnreadPrefix(latest.current.chat.getSnapshot().messages, unread?.firstUnreadMessageId ?? null, seen.current));
    };
    const observer = new IntersectionObserver(observe, { root: history, threshold: [0, .5, 1] });
    for (const article of history.querySelectorAll('article[data-message-id][data-own="false"]')) observer.observe(article);
    history.addEventListener("scroll", observe, { passive: true });
    workspace.addEventListener("focusin", observe);
    const focusOut = () => { queueMicrotask(() => { if (!active()) { seen.current.clear(); options.controller.cancelObserved(); } }); };
    workspace.addEventListener("focusout", focusOut);
    window.addEventListener("focus", observe);
    observe();
    return () => { options.controller.setReadEligibility(() => false); observer.disconnect(); history.removeEventListener("scroll", observe); workspace.removeEventListener("focusin", observe); workspace.removeEventListener("focusout", focusOut); window.removeEventListener("focus", observe); };
  }, [options.controller, options.chat, options.history, options.workspace, options.ready, messages, state.unread]);

  return state;
}
