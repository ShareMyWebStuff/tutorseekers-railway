"use client";

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { useChatUnread, useRoomUnreadCount } from "../chat-unread/unread-provider";
import { useRoomRealtime } from "../realtime/realtime-bindings";
import { isRoomUnreadChangedEvent } from "../../../shared/realtime/room-unread-events";
import type { RoomChatController } from "./controller";
import { visibleRoomUnreadPrefix, type RoomUnreadController } from "./room-unread-controller";
import { conversationReadViewport, observeReadableMessage, type LongMessageProgress } from "./room-unread-visibility";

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
  const latest = useRef(options), seen = useRef(new Set<string>()), longMessages = useRef(new Map<string, LongMessageProgress>()), mounted = useRef({ epoch: 0 }), priorWrites = useRef(0);
  const ownership = useRef({ roomId: options.roomId, controller: options.controller, chat: options.chat });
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
    const prior = ownership.current;
    if (!options.ready || prior.roomId !== options.roomId || prior.controller !== options.controller || prior.chat !== options.chat) {
      seen.current.clear(); longMessages.current.clear(); options.controller.setReadEligibility(() => false);
      if (!options.ready) options.controller.pause();
    }
    ownership.current = { roomId: options.roomId, controller: options.controller, chat: options.chat };
  }, [options.controller, options.chat, options.roomId, options.ready]);

  useEffect(() => {
    const lifecycle = mounted.current, epoch = ++lifecycle.epoch;
    return () => { queueMicrotask(() => { if (lifecycle.epoch === epoch) options.controller.stop(); }); };
  }, [options.controller]);

  useEffect(() => {
    const current = () => latest.current.ready && document.visibilityState === "visible";
    const recover = () => { if (current()) void options.controller.load(); };
    const unsubscribe = subscribeEvent("chat:unread-changed", value => {
      if (!isRoomUnreadChangedEvent(value)) return;
      if (value.reset) { seen.current.clear(); longMessages.current.clear(); options.controller.clear(); recover(); }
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
    const canonical = new Set(messages.filter(message => !message.removed).map(message => message.id));
    seen.current = new Set([...seen.current].filter(id => canonical.has(id)));
    for (const id of longMessages.current.keys()) if (!canonical.has(id)) longMessages.current.delete(id);
    const focused = () => {
      const owner = latest.current;
      return owner.ready && owner.chat.getSnapshot().access === "ready" && !owner.chat.getSnapshot().historyLoading
        && document.visibilityState === "visible" && document.hasFocus()
        // Restoring focus after reporting is not deliberate conversation
        // reading. History/composer focus still supplies normal evidence.
        && !!document.activeElement && !document.activeElement.closest("[data-message-report-action],[data-room-pin-action]") && workspace.contains(document.activeElement);
    };
    const active = () => focused() && conversationReadViewport(history) !== null;
    options.controller.setReadEligibility(active);
    const articles = [...history.querySelectorAll<HTMLElement>('article[data-message-id][data-own="false"]:not([data-removed="true"])')];
    let frame: number | null = null, disposed = false;
    const retire = () => { seen.current.clear(); longMessages.current.clear(); options.controller.cancelObserved(); };
    const measure = () => {
      frame = null;
      if (disposed) return;
      if (!focused()) { retire(); return; }
      const viewport = conversationReadViewport(history);
      if (!viewport) { longMessages.current.clear(); options.controller.cancelObserved(); return; }
      for (const article of articles) {
        const id = article.dataset.messageId;
        if (!id || !canonical.has(id) || seen.current.has(id)) continue;
        const result = observeReadableMessage(article, history, viewport, longMessages.current.get(id));
        if (result.progress) longMessages.current.set(id, result.progress);
        else longMessages.current.delete(id);
        if (result.read) { seen.current.add(id); longMessages.current.delete(id); }
      }
      const unread = options.controller.getSnapshot().unread;
      options.controller.observe(visibleRoomUnreadPrefix(latest.current.chat.getSnapshot().messages, unread?.firstUnreadMessageId ?? null, seen.current));
    };
    const observe = () => { if (!disposed && frame === null) frame = window.requestAnimationFrame(measure); };
    const observer = new IntersectionObserver(observe, { root: history, threshold: [0, .36, .6, 1] });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(observe);
    for (const article of articles) observer.observe(article);
    const presentations = new Set<HTMLElement>();
    for (let element: HTMLElement | null = history; element; element = element.parentElement) presentations.add(element);
    for (const article of articles) for (let element: HTMLElement | null = article; element && element !== history; element = element.parentElement) presentations.add(element);
    const mutation = typeof MutationObserver === "undefined" ? null : new MutationObserver(records => {
      // Incomplete long-message coverage cannot cross a presentation change;
      // already valid normal reading evidence survives ordinary scrolling.
      for (const record of records) {
        const id = (record.target as HTMLElement).dataset.messageId;
        if (id) longMessages.current.delete(id); else longMessages.current.clear();
      }
      observe();
    });
    for (const element of presentations) { resize?.observe(element); mutation?.observe(element, { attributes: true, attributeFilter: ["class", "style", "hidden", "inert", "aria-hidden"] }); }
    // Captured document scroll includes nested scrolling ancestors as well as
    // the history. All notifications coalesce into one measurement per frame.
    document.addEventListener("scroll", observe, { passive: true, capture: true });
    workspace.addEventListener("focusin", observe);
    const focusOut = () => { queueMicrotask(() => { if (!disposed && !focused()) retire(); }); };
    workspace.addEventListener("focusout", focusOut);
    window.addEventListener("focus", observe);
    window.addEventListener("resize", observe);
    const visual = window.visualViewport;
    visual?.addEventListener("resize", observe); visual?.addEventListener("scroll", observe);
    const inactive = () => { if (!focused()) retire(); observe(); };
    window.addEventListener("blur", inactive);
    document.addEventListener("visibilitychange", inactive);
    observe();
    return () => {
      disposed = true; if (frame !== null) window.cancelAnimationFrame(frame);
      options.controller.setReadEligibility(() => false); observer.disconnect(); resize?.disconnect(); mutation?.disconnect();
      document.removeEventListener("scroll", observe, true); workspace.removeEventListener("focusin", observe); workspace.removeEventListener("focusout", focusOut);
      window.removeEventListener("focus", observe); window.removeEventListener("resize", observe); window.removeEventListener("blur", inactive); document.removeEventListener("visibilitychange", inactive);
      visual?.removeEventListener("resize", observe); visual?.removeEventListener("scroll", observe);
    };
  }, [options.controller, options.chat, options.history, options.workspace, options.ready, messages, state.unread]);

  return state;
}
