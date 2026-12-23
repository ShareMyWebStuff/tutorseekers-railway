"use client";

import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import { flushSync } from "react-dom";
import { ArrowLeft, ArrowDown, RefreshCw, Send, Users, Search,X } from "lucide-react";
import {Bookmark} from "lucide-react";
import {savedMessagesHref} from "../../../shared/chat-bookmarks";
import {createBookmarkController} from "./bookmark-controller";
import {useBookmarks} from "./use-bookmarks";
import {createReactionController} from "./reaction-controller";
import {useRoomReactions,ReactionStatus,ReactionControls} from "./room-reactions";
import {createPinController} from "./pin-controller";
import {RoomPins,useRoomPins} from "./room-pins";
import { createRoomSearchController } from "./search-controller";
import { createRoomSearchTransport } from "./search-transport";
import { RoomSearchPanel } from "./search-panel";
import type { RoomSearchResult } from "../../lib/chat-rooms/search-types";
import { authClient } from "@/lib/auth-client";
import type { RoomChatShell,RoomChatMessage } from "@/lib/chat-rooms/message-types";
import type { DirectoryQuery } from "@/lib/chat-rooms/directory-types";
import { directoryQueryParams } from "@/lib/chat-rooms/directory-validation";
import { subscribeLocalAuthInvalidation } from "@/components/realtime/auth-invalidation";
import { DirectorySessionActionsContext } from "@/components/chat-directory/membership-context";
import { LeaveRoomButton } from "@/components/chat-directory/membership-actions";
import { Button } from "@/components/ui/button";
import { createRoomChatController, maximumRejectedMessages } from "./controller";
import {useMentionPicker} from "./mention-picker";
import {EditDialog,type EditSelection} from "./edit-dialog";
import {FileCard,useAttachments} from "./attachments";
import {createEditProjection,currentEditProjection,editPresentation} from "./edit-projection";
import { createRoomChatTransport } from "./transport";
import { RoomMessageHistory, type ChatClock } from "./message-history";
import { useRealtimeRoomMessages } from "./use-realtime-room-messages";
import { RejectedMessageRecovery } from "./rejected-messages";
import type { RoomOccupancySource } from "./room-occupancy-controller";
import { useRoomOccupancy } from "./use-room-occupancy";
import { RoomOnlineButton, RoomParticipantsPanel } from "./room-participants";
import { useRoomTyping } from "./use-room-typing";
import { RoomTypingIndicator } from "./room-typing-indicator";
import { createRoomUnreadController, createRoomUnreadTransport } from "./room-unread-controller";
import { useRoomUnreadProgress } from "./use-room-unread-progress";
import { useActiveNotificationRoom } from "../chat-notifications/notification-provider";
import { RoomNotificationSettings } from "../chat-notifications/room-notification-settings";
import { MessageReportAction } from "../chat-moderation/report-message";
import { participantPostingMuteNotice } from "../../lib/chat-rooms/client/posting-mutes";

async function sessionScope(userId: string, sessionId: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["chat-directory-v1", userId, sessionId])));
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
type ScrollPosition = { id: string | null; top: number; scrollTop: number; nearBottom: boolean; kind: "older" | "newer" | "initial" | "unread" | "verify" | "sent" };
type DividerViewportProps = { reactionItems?:readonly unknown[]; boundary: string | null; revision: number; ready: boolean; history: RefObject<HTMLDivElement | null>; children: ReactNode };
type DividerViewportSnapshot = { id: string; top: number; followBottom:boolean };

/** Capture immediately before React changes the divider or reaction rows. Earlier resizing,
 * reflow or page scrolling must never be mistaken for that commit's movement. */
class UnreadDividerViewport extends Component<DividerViewportProps, object, DividerViewportSnapshot | null> {
  getSnapshotBeforeUpdate(previous: Readonly<DividerViewportProps>): DividerViewportSnapshot | null {
    if (!previous.ready || !this.props.ready || previous.revision !== this.props.revision ||
      (previous.boundary === this.props.boundary && previous.reactionItems === this.props.reactionItems)) return null;
    const element = this.props.history.current;
    if (!element) return null;
    const bounds = element.getBoundingClientRect();
    const anchor = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.getBoundingClientRect().bottom > bounds.top + 3);
    return bounds.height > 0 && anchor?.dataset.messageId ? { id: anchor.dataset.messageId, top: anchor.getBoundingClientRect().top - bounds.top,
      followBottom: previous.boundary===this.props.boundary && element.scrollHeight-element.scrollTop-element.clientHeight<=2 } : null;
  }
  componentDidUpdate(_previous: Readonly<DividerViewportProps>, _state: Readonly<object>, snapshot?: DividerViewportSnapshot | null) {
    const element = this.props.history.current;
    if (!snapshot || !element) return;
    if (snapshot.followBottom) { element.scrollTop=element.scrollHeight; return; }
    const anchor = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.dataset.messageId === snapshot.id);
    if (anchor) element.scrollTop += anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - snapshot.top;
  }
  render() { return this.props.children; }
}

/** All protected metadata and bodies arrive through the client transport. The
 * server shell contains neither, so a confirmed loss removes every DOM copy. */
type RoomWorkspaceProps = { roomId: string; shell: RoomChatShell; scope: string; query: DirectoryQuery };
export function RoomChatWorkspace(props: RoomWorkspaceProps) {
  // A hidden Activity disconnects effects but preserves state. Retire the
  // entire controller tree on hide so a history restore starts with no rows,
  // draft or old subscription and must pass the ordinary admission checks.
  const [visit, setVisit] = useState(0);
  useLayoutEffect(() => () => setVisit(previous => previous + 1), []);
  return <RoomVisit key={visit} {...props} />;
}

function RoomVisit({ roomId, shell, scope, query }: RoomWorkspaceProps) {
  const [edits]=useState(createEditProjection);
  const [controller] = useState(() => createRoomChatController({...shell, awaitSubscription:true}, createRoomChatTransport(roomId, shell.context,edits)));
  const [unreadController] = useState(() => createRoomUnreadController(createRoomUnreadTransport(roomId, shell.context)));
  const [bookmarkController]=useState(()=>createBookmarkController(roomId,shell.context,scope));
  const [reactionController]=useState(()=>createReactionController(roomId,shell.context,scope));
  const [pinController]=useState(()=>createPinController(roomId,shell.context,fetch,scope));
  const [searchController]=useState(()=>createRoomSearchController(createRoomSearchTransport(roomId,shell.context,edits)));
  const searchState=useSyncExternalStore(searchController.subscribe,searchController.getSnapshot,searchController.getServerSnapshot);
  // The fragment is never sent as a request URL or logged as a search term.
  const savedTarget=useRef<string|null>(null);
  useLayoutEffect(()=>{
    const match=/^#saved=([0-9a-f-]{36})$/i.exec(window.location.hash);
    if(match){
      savedTarget.current=match[1];
      searchController.prepareSaved(match[1]);
      // Keep the target through session recovery until the user leaves history.
    }
  },[searchController]);
  const clearSavedTarget=()=>{
    if(savedTarget.current && window.location.hash==="#saved="+savedTarget.current)
      window.history.replaceState(window.history.state,"",window.location.pathname+window.location.search);
    savedTarget.current=null;
  };
  const searchTrigger=useRef<HTMLButtonElement>(null);
  const latestAfterSearch=useRef(false);
  const composerFocusIntent=useRef(0);
  const unreadOpened = useRef(false), unreadPositionMessage = useRef<string | null>(null), unreadPositionPending = useRef(false);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const session = authClient.useSession();
  const [editGeneration,setEditGeneration]=useState(0);
  const [selection,setSelection]=useState<EditSelection|null>(null);
  useLayoutEffect(()=>{
    searchController.trackEditor(selection?.mode==="edit"?selection.original.id:null);
  },[searchController,selection]);
  const [expiredEdit,setExpiredEdit]=useState<string|null>(null);
  const [clock, setClock] = useState<ChatClock>(null);
  const [jump, setJump] = useState(false);
  const [occupancySource, setOccupancySource] = useState<RoomOccupancySource | null>(null);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [quoteNotice,setQuoteNotice]=useState("");
  const [reportingOpen, setReportingOpen] = useState(false), reports = useRef(new Set<string>());
  const reporting = useCallback((messageId: string, open: boolean) => { if (open) reports.current.add(messageId); else reports.current.delete(messageId); setReportingOpen(reports.current.size > 0); }, []);
  const peopleTrigger = useRef<HTMLButtonElement>(null);
  const history = useRef<HTMLDivElement>(null), textarea = useRef<HTMLTextAreaElement>(null), protectedContent = useRef<HTMLDivElement>(null);
  const suspended = useRef(false), validated = useRef<string | null>(null), mountEpoch = useRef(0);
  const verification = useRef({ running: false, pending: false, mounted: true, abort: null as AbortController | null, timeout: null as ReturnType<typeof setTimeout> | null });
  const authEpoch = useRef(0), composing = useRef(false), scroll = useRef<ScrollPosition | null>(null), positioned = useRef(false);
  const focusedComposer = useRef(false);
  const userId = session.data?.user.id, sessionId = session.data?.session.id;
  const pending = session.isPending, errorStatus = session.error?.status, failedSession = !!session.error;
  const returnParams = directoryQueryParams(query).toString();
  // The fallback preserves ordinary document navigation in environments
  // without the observer used by the Next link component.
  const backHref = `/chat-rooms${returnParams ? `?${returnParams}` : ""}`;
  const backLabel = <><ArrowLeft className="size-4" aria-hidden="true" />Back to Chat Rooms</>;
  const backClass = "mb-2 inline-flex min-h-9 items-center gap-2 rounded text-xs font-medium underline-offset-4 hover:underline";
  const firstParams = directoryQueryParams({ ...query, cursor: undefined }).toString();
  const departureHref = `/chat-rooms${firstParams ? `?${firstParams}` : ""}`;

  const capture = (kind: ScrollPosition["kind"], background = false) => {
    const element = history.current;
    if (!element || element.offsetHeight === 0) return false;
    const bounds = element.getBoundingClientRect();
    const anchor = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.getBoundingClientRect().bottom > bounds.top + 3);
    scroll.current = { id: anchor?.dataset.messageId ?? null, top: anchor ? anchor.getBoundingClientRect().top - bounds.top : 0, scrollTop: element.scrollTop, nearBottom: element.scrollHeight - element.scrollTop - element.clientHeight < 90, kind };
    // Incoming work never restores focus: the mounted editor already retains
    // it, and the reader may deliberately focus another control during fetch.
    focusedComposer.current = !background && document.activeElement === textarea.current;
    return !scroll.current.nearBottom;
  };
  const conceal = () => {
    searchController.setReady(false);
    capture("verify");
    unreadController.pause();
    const element = protectedContent.current;
    if (element) { element.hidden = true; element.inert = true; element.setAttribute("aria-hidden", "true"); }
    controller.conceal();
  };
  const verifyHistoryAccess = async () => {
    capture("verify");
    if (!unreadOpened.current) {
      const epoch = authEpoch.current;
      const unread = await unreadController.load();
      if (epoch !== authEpoch.current || suspended.current || document.visibilityState === "hidden" || controller.getSnapshot().access === "denied") return;
      if (!unread) {
        if (unreadController.getSnapshot().denied) deny();
        else controller.temporary("We couldn't load your unread position. Check access again to retry safely.");
        return;
      }
      unreadOpened.current = true; unreadPositionMessage.current = unread.firstUnreadMessageId; unreadPositionPending.current = unread.firstUnreadCursor !== null;
      capture(unread.firstUnreadCursor ? "unread" : "initial");
      return controller.unread(unread.firstUnreadCursor);
    }
    return controller.verify(scroll.current?.nearBottom === false);
  };
  const invalidateVerification = () => {
    authEpoch.current++;
    const work = verification.current;
    work.abort?.abort();
    if (work.timeout !== null) clearTimeout(work.timeout);
    work.timeout = null;
  };
  const deny = () => { searchController.deny(); invalidateVerification(); verification.current.pending = false; suspended.current = true; unreadController.clear(); controller.deny(); };
  useLayoutEffect(()=>{searchController.setDenied(deny);});
  const verifySession = async () => {
    const work = verification.current;
    if (!work.mounted || controller.getSnapshot().access === "denied") return;
    // A single pending bit replaces older focus requests. Aborting invalidated
    // work does not start a second fetch until the first one has settled.
    invalidateVerification(); work.pending = true;
    if (work.running) return;
    work.running = true;
    const foreground = () => document.visibilityState !== "hidden";
    try {
      while (work.pending && work.mounted && foreground() && controller.getSnapshot().access !== "denied") {
        work.pending = false;
        const epoch = authEpoch.current, abort = new AbortController();
        work.abort = abort;
        const timeout = setTimeout(() => abort.abort(), 10_000);
        work.timeout = timeout;
        const current = () => work.mounted && epoch === authEpoch.current && !abort.signal.aborted && document.visibilityState !== "hidden" && controller.getSnapshot().access !== "denied";
        conceal();
        try {
          const result = await authClient.getSession({ query: { disableCookieCache: true }, fetchOptions: { signal: abort.signal } });
          if (!current()) continue;
          if (result.error) {
            if ([401, 403].includes(result.error.status)) deny(); else controller.temporary();
            continue;
          }
          if (!result.data?.user.id || !result.data.session.id) { deny(); continue; }
          const observedScope = await sessionScope(result.data.user.id, result.data.session.id);
          if (!current()) continue;
          if (observedScope !== scope) { deny(); continue; }
          suspended.current = false;
          validated.current = JSON.stringify([result.data.user.id, result.data.session.id]);
          await verifyHistoryAccess();
        } catch {
          if (work.mounted && epoch === authEpoch.current && foreground() && controller.getSnapshot().access !== "denied") controller.temporary();
        } finally { clearTimeout(timeout); if (work.timeout === timeout) work.timeout = null; if (work.abort === abort) work.abort = null; }
      }
    } finally { work.running = false; }
  };
  const liveStatus = useRealtimeRoomMessages({
    roomId, controller, enabled: state.access !== "denied", ready: state.access === "ready",
    subscriptionChanged: source => {
      if (!source) {
        setEditGeneration(edits.invalidate());
        capture("verify", true);
        searchController.setReady(false);
      }
      setOccupancySource(source);
    },
    mentionsChanged:()=>flushSync(()=>{
      searchController.retireMentions();
      return controller.retireMentions();
    }),
    contentChanged: reset => {
      const invalidate = () => {
        if (reset) setEditGeneration(edits.invalidate());
        controller.contentChanged(reset);
        pinController.retire();
        searchController.contentChanged(reset);
      };
      if (reset) flushSync(invalidate);
      else invalidate();
    },
    messageModerated: (id,_revision,removed)=>{flushSync(()=>{bookmarkController.retire();reactionController.retire();pinController.retire();searchController.moderated(id);});if(removed===false)void searchController.refreshWindow();},
    canRefresh: () => !suspended.current && document.visibilityState !== "hidden" && controller.getSnapshot().access === "ready",
    beforeUpdate: () => capture("newer", true),
    accessChanged: () => {
      const visible = !suspended.current && document.visibilityState !== "hidden";
      flushSync(conceal);
      if (visible) void verifyHistoryAccess();
    },
    unavailable: confirmed => {
      if (confirmed) { flushSync(deny); return; }
      const visible = !suspended.current && document.visibilityState !== "hidden";
      flushSync(conceal);
      if (visible) void verifyHistoryAccess();
    },
  });

  useLayoutEffect(() => {
    let stopped = false;
    const identity = userId && sessionId ? JSON.stringify([userId, sessionId]) : null;
    if ([401, 403].includes(errorStatus ?? 0) || (validated.current && identity && validated.current !== identity) || (!pending && !failedSession && !identity)) {
      deny();
    } else if (failedSession) {
      invalidateVerification(); conceal(); controller.temporary();
    } else if (!pending && userId && sessionId && !suspended.current) {
      const epoch = ++authEpoch.current;
      void sessionScope(userId, sessionId).then(observed => {
        if (stopped || epoch !== authEpoch.current || suspended.current || document.visibilityState === "hidden") return;
        if (observed !== scope) deny();
        else { validated.current = identity; void verifyHistoryAccess(); }
      }).catch(() => { if (!stopped) controller.temporary(); });
    }
    return () => { stopped = true; };
    // Only public account/session changes trigger this check; no background poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, userId, sessionId, pending, failedSession, errorStatus, controller]);

  useEffect(() => {
    const mounted = ++mountEpoch.current;
    const work = verification.current;
    work.mounted = true;
    const unsubscribe = subscribeLocalAuthInvalidation(action => { if (action === "suspend") flushSync(deny); });
    const hide = () => {
      // A single departure can emit blur, pagehide, visibilitychange and
      // freeze. Conceal synchronously once, but always retire a new check.
      if (suspended.current && !work.pending && !work.abort) return;
      suspended.current = true;
      work.pending = false;
      invalidateVerification();
      flushSync(() => { setEditGeneration(edits.invalidate()); conceal(); });
    };
    const show = () => {
      // Only equivalent foreground events of this visit can join. Explicit
      // access invalidations and post-ticket checks always verify afresh.
      if (work.pending || (work.abort && !work.abort.signal.aborted)) return;
      if (suspended.current && document.visibilityState !== "hidden") void verifySession();
    };
    const pageshow = (event: PageTransitionEvent) => { if (event.persisted) { hide(); show(); } };
    const visibility = () => { if (document.visibilityState === "hidden") hide(); else show(); };
    document.addEventListener("freeze",hide);document.addEventListener("resume",show);
    window.addEventListener("pagehide", hide); window.addEventListener("pageshow", pageshow);
    window.addEventListener("blur", hide); window.addEventListener("focus", show); document.addEventListener("visibilitychange", visibility);
    return () => {
      work.mounted = false; work.pending = false; invalidateVerification();
      document.removeEventListener("freeze",hide);document.removeEventListener("resume",show);
      unsubscribe(); window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", pageshow);
      window.removeEventListener("blur", hide); window.removeEventListener("focus", show); document.removeEventListener("visibilitychange", visibility);
      // These lifecycle counters intentionally remain live across StrictMode's
      // setup/cleanup rehearsal; only the final unmount disposes the store.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      queueMicrotask(() => { if (mountEpoch.current === mounted) { authEpoch.current++; searchController.dispose(); controller.stop(); } });
    };
    // Event handlers deliberately read the live controller and lifecycle refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller]);

  useEffect(() => {
    if (state.access !== "ready") return;
    let stopped = false;
    // Refresh relative day labels whenever a successful user-driven access or
    // history operation completes, including a tab returning after midnight.
    queueMicrotask(() => { if (!stopped) setClock({ now: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }); });
    return () => { stopped = true; };
  }, [state.access, state.revision, peopleOpen]);

  useLayoutEffect(() => {
    if (state.access !== "ready") return;
    const element = history.current;
    if (!element) return;
    const saved = scroll.current;
    if (unreadPositionPending.current || saved?.kind === "unread") {
      const divider = [...element.querySelectorAll<HTMLElement>("[data-unread-divider]")].find(item => item.dataset.unreadDivider === unreadPositionMessage.current);
      const anchor = divider ?? [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.dataset.messageId === unreadPositionMessage.current);
      element.scrollTop = anchor ? element.scrollTop + anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - 12 : 0;
      unreadPositionPending.current = false;
    } else if (!saved && !positioned.current || saved?.kind === "initial" || saved?.kind === "sent" || saved?.kind === "newer" && saved.nearBottom) {
      element.scrollTop = element.scrollHeight;
    } else if (saved) {
      const anchor = saved.id ? [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.dataset.messageId === saved.id) : null;
      element.scrollTop = anchor ? element.scrollTop + anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.top : saved.scrollTop;
    }
    // Expiry checks and coalesced permission responses can update the same
    // window after its one navigation capture was consumed. They retain the
    // native viewport rather than treating that missing capture as first load.
    positioned.current = true;
    setJump(element.scrollHeight - element.scrollTop - element.clientHeight > 90);
    if (saved && focusedComposer.current) textarea.current?.focus({ preventScroll: true });
    scroll.current = null;
  }, [state.access, state.revision]);

  useLayoutEffect(() => {
    const element = textarea.current;
    if (element) { element.style.height = "0px"; element.style.height = `${Math.min(Math.max(element.scrollHeight, 46), Math.min(160, window.innerHeight * .24))}px`; }
  }, [state.draft, state.access]);

  const ready = state.access === "ready";
  const searchReady=ready&&occupancySource!==null;
  const displayedMessages=searchState.window?.items??(searchState.historical?[]:[...state.messages,...state.ownMessages]);
  const navigation=searchState.historical?"history-"+searchState.navigationRevision:"live";
  const visibleIds=displayedMessages.filter(message=>!message.removed).map(message=>message.id).join(",");
  const bookmarksEnabled=searchReady&&state.quotesReady&&!!state.room?.bookmarksEnabled;
  const bookmarks=useBookmarks(bookmarkController,bookmarksEnabled?occupancySource:null,
    bookmarksEnabled?visibleIds:"",navigation,state.historyAuthority,()=>void verifySession(),()=>{
      const target=savedTarget.current;
      if(target)searchController.recoverSaved(target,true);
    });
  const reactionsEnabled=searchReady&&state.quotesReady&&!!state.room?.reactionLimit;
  const reactionState=useRoomReactions(reactionController,reactionsEnabled?occupancySource:null,
    reactionsEnabled?visibleIds:"",navigation,
    JSON.stringify([state.historyAuthority,state.room?.canSend,state.room?.reactionLimit]),()=>void verifySession());
  const pinsEnabled=searchReady&&state.quotesReady&&state.room?.pinsEnabled===true;
  const pins=useRoomPins(pinController,pinsEnabled?occupancySource:null,()=>void verifySession());
  const pinnedIds=new Set(pinsEnabled?pins.items.map(item=>item.id):[]);
  useLayoutEffect(()=>{searchController.setReady(searchReady);},[searchReady,searchController,occupancySource]);
  const savedAuthority=useRef(state.historyAuthority);
  useLayoutEffect(()=>{
    const target=savedTarget.current;
    const changed=savedAuthority.current!==state.historyAuthority;
    savedAuthority.current=state.historyAuthority;
    if(bookmarksEnabled&&target)searchController.recoverSaved(target,changed);
  },[bookmarksEnabled,searchController,state.historyAuthority,occupancySource]);
  // Historical readers retain the existing Jump to latest indicator instead of
  // another toast. This signal never supplies automatic read evidence.
  useActiveNotificationRoom(roomId, ready, !searchState.historical && !jump && !state.hasMoreNewer);
  const unreadState = useRoomUnreadProgress({ roomId, controller: unreadController, chat: controller, ready: ready && !selection && !reportingOpen && !searchState.readPaused, history, workspace: protectedContent, denied: deny });
  // Entry/navigation positioning is historical. The rendered divider always
  // follows the latest authoritative boundary in the current authorised page.
  const unreadId = ready && unreadState.unread?.count !== "0" ? unreadState.unread?.firstUnreadMessageId : null;
  const visibleUnreadBoundary = state.messages.some(message => message.id === unreadId && !message.isOwnMessage && !message.removed) ? unreadId ?? null : null;
  const occupancyEligible = ready && (state.room?.status === "active" || state.room?.status === "locked");
  const occupancy = useRoomOccupancy({ roomId, source: occupancySource, enabled: occupancyEligible, opened: peopleOpen });
  const checkingTyping = () => state.access === "checking" && !pending && !failedSession && !suspended.current && validated.current === JSON.stringify([userId, sessionId]);
  const typing = useRoomTyping({ roomId, source: occupancySource, enabled: occupancyEligible, canPost: ready && state.room?.canSend === true && !state.sending, checking: checkingTyping });
  const canAct = () => controller.getSnapshot().access === "ready" && !suspended.current;
  const focusedNavigation=useRef(0);
  const focusSearchTarget=useCallback(()=>{
    const id=searchController.getSnapshot().selectedId;
    const node=[...(history.current?.querySelectorAll<HTMLElement>("article[data-message-id]")??[])].find(n=>n.dataset.messageId===id);
    if(node){node.tabIndex=-1;node.focus({preventScroll:true});node.scrollIntoView({block:"center",behavior:window.matchMedia?.("(prefers-reduced-motion: reduce)").matches?"instant":"smooth"});}
  },[searchController]);
  useEffect(()=>{
    if(!searchState.historical||!searchState.selectedId||selection)return;
    // Search closes its own dialog and already owns the focus transition.
    // Only the saved deep link has to wait for the initial document layout.
    if(!savedTarget.current){focusSearchTarget();return;}
    const frame=requestAnimationFrame(()=>{
      if(!searchController.getSnapshot().open&&focusedNavigation.current!==searchState.navigationRevision){
        focusedNavigation.current=searchState.navigationRevision;
        focusSearchTarget();
      }
    });
    return ()=>cancelAnimationFrame(frame);
  },[searchState.historical,searchState.selectedId,searchState.navigationRevision,focusSearchTarget,searchController,selection]);
  const navigateMessage=async(messageId:string,quoted=false)=>{
    if(!canAct())return;
    setSelection(null);
    clearSavedTarget();
    if(quoted)setQuoteNotice("");
    const navigation=searchController.view(messageId,undefined,quoted),owner=searchController.navigationEpoch();
    const accepted=await navigation;
    if(owner!==searchController.navigationEpoch())return;
    const latest=searchController.getSnapshot();
    if(accepted&&latest.window?.targetId===messageId&&!latest.contextBusy) {searchController.close(true);focusSearchTarget();}
    else if(quoted&&canAct()&&!latest.contextBusy&&["stale","error"].includes(latest.status)){
      setQuoteNotice("Original message unavailable. Check current room access or try again.");
      if(latest.unavailableId===messageId){bookmarkController.retire();reactionController.retire();pinController.retire();controller.originalUnavailable(messageId);void controller.reconcileLive(true);void searchController.refreshWindow();}
      else{conceal();void verifySession();}
    }
  };
  const viewSearchResult=(result:RoomSearchResult)=>navigateMessage(result.id);
  const chooseReply=(message:RoomChatMessage)=>{if(!canAct()||!searchReady)return;composerFocusIntent.current++;latestAfterSearch.current=false;capture("verify",true);if(controller.selectReply(message))textarea.current?.focus({preventScroll:true});};
  const cancelReply=()=>{composerFocusIntent.current++;latestAfterSearch.current=false;capture("verify",true);controller.cancelReply();textarea.current?.focus({preventScroll:true});};
  const returnToLatest=async()=>{if(!canAct())return;setSelection(null);clearSavedTarget();const owner=searchController.cancelNavigation(),focusOwner=composerFocusIntent.current;capture("initial");await controller.latest();if(canAct()){latestAfterSearch.current=focusOwner===composerFocusIntent.current;if(!searchController.latest(owner))latestAfterSearch.current=false;}else latestAfterSearch.current=false;};
  useLayoutEffect(()=>{if(ready&&!searchState.historical&&latestAfterSearch.current){latestAfterSearch.current=false;const element=history.current;if(element){element.scrollTop=element.scrollHeight;element.focus({preventScroll:true});}}},[ready,searchState.historical,state.revision]);
  const picker=useMentionPicker(controller,state,roomId,shell.context,textarea,ready&&occupancySource!==null);
  const changeDraft = (value: string,nativeEvent?:Event) => {
    if (!canAct()) return;
    const changed = value !== controller.getSnapshot().draft;
    if(changed){composerFocusIntent.current++;latestAfterSearch.current=false;}
    controller.setDraft(value,picker.range(nativeEvent));
    if (changed && controller.getSnapshot().draft === value) typing.input(!!value.trim());
  };
  const changePeopleOpen = (open: boolean) => { if (open && !canAct()) return; capture("verify", true); setPeopleOpen(open); };
  const run = (kind: ScrollPosition["kind"], action: () => Promise<void>) => { if (!canAct()) return; capture(kind); void action(); };
  const jumpToLatest = () => {
    if (!canAct()) return;
    if (searchState.historical || searchState.readPaused) {
      void returnToLatest();
      return;
    }
    // The latest authorised rows may already be mounted. Move to them on
    // activation, then follow the fresh page when reconciliation completes.
    const element = history.current;
    if (element) element.scrollTop = element.scrollHeight;
    run("initial", controller.latest);
  };
  const goToUnread = async () => {
    if (!canAct()) return;
    clearSavedTarget();
    searchController.close(); searchController.latest();
    const unread = await unreadController.load();
    if (!canAct() || !unread) return;
    unreadPositionMessage.current = unread.firstUnreadMessageId;
    unreadPositionPending.current = unread.firstUnreadCursor !== null;
    run(unread.firstUnreadCursor ? "unread" : "initial", () => controller.unread(unread.firstUnreadCursor));
  };
  const markAllRead = async () => {
    const token = unreadController.getSnapshot().unread?.readToken;
    if (!canAct() || !token) return;
    if (await unreadController.markAll(token) && canAct()) controller.announce("Messages up to the agreed snapshot were marked as read. Newer messages stay unread.");
  };
  const files=useAttachments(roomId, shell.context, state);
  const send = () => {
    typing.stop();
    if(!files.busy&&controller.getSnapshot().room?.canSend&&controller.getSnapshot().sendCooldownUntil===null)
      run("sent",()=>controller.send(files.ids));
  };
  const count = [...state.draft].length;
  const sendCoolingDown = state.sendCooldownUntil !== null;
  const rejectedLimitReached = state.rejected.length >= maximumRejectedMessages && !state.failed.some(attempt => attempt.body === state.draft&&attempt.replyToMessageId===state.replyTarget?.id);
  const copyRejected = async (id: string) => {
    if (!canAct()) return;
    const attempt = controller.getSnapshot().rejected.find(item => item.id === id);
    if (!attempt) return;
    try {
      await navigator.clipboard.writeText(attempt.body);
      controller.announce("Rejected message text copied. Nothing has been sent.");
    } catch { controller.announce("The text could not be copied. Select the rejected text and copy it manually."); }
  };
  const room = state.room;
  const bookmarkAction=(id:string)=>{
    const item=bookmarks.byId.get(id);
    if(!item)return;
    return {saved:item.saved,busy:bookmarks.busy||bookmarks.sendBlocked,
      toggle:()=>{if(canAct())void bookmarkController.submit({messageId:id,saved:!item.saved,revision:item.revision});}};
  };
  // A saved window may disappear while its authority is rechecked. Keep
  // the editor outside the row, bound to the original session and admission.
  const editOwner=JSON.stringify([userId,sessionId,roomId,shell.context]);
  const selectedMessage=selection&&(displayedMessages.find(m=>m.id===selection.original.id)??searchState.detachedEdit);
  const access=searchState.historical?searchState.contextAccess:"idle";
  const recovering=access==="temporary"||access==="limited";
  const presentation=selection&&selection.owner===editOwner&&searchReady&&state.quotesReady
    ?editPresentation(selection.mode,selection.original,selectedMessage??undefined,editGeneration,!!room?.canSend,
      access):"withdraw";
  if(selection&&presentation==="withdraw")setSelection(null);
  if (state.access === "denied") return <RoomChatUnavailable href={backHref} />;
  const refreshEdit=()=>{
    if(!canAct())return;
    capture("verify",true);
    controller.contentChanged();
    pinController.retire();
    searchController.contentChanged();
    void controller.reconcileLive(true);
  };
  const renderMessageActions=(message:RoomChatMessage)=><MessageReportAction roomId={roomId} roomName={room?.name??""} context={shell.context} message={message} ready={ready} reporting={reporting} userId={userId} sessionId={sessionId}
    editing={searchReady&&state.quotesReady&&currentEditProjection(message,editGeneration)&&message.isOwnMessage&&(message.editToken||message.canViewEdits)?{
      canSend:!!room?.canSend&&expiredEdit!==message.id,
      open:(mode,trigger)=>{
        if(!canAct())return;
        setSelection({owner:editOwner,original:message,mode,trigger});
      }
    }:undefined}
    bookmark={bookmarkAction(message.id)}
    pin={pinsEnabled&&room?.canSend&&pins.revision?{pinned:pinnedIds.has(message.id),busy:pins.busy||pins.sendBlocked,toggle:()=>{if(canAct())void pinController.toggle(message.id);}}:undefined}
    reply={searchReady&&state.quotesReady&&room?.canSend&&room.repliesEnabled?()=>chooseReply(message):undefined} />;
  const originalNavigation=searchReady&&!searchState.limited?(id:string)=>void navigateMessage(id,true):undefined;
  return <DirectorySessionActionsContext.Provider value={{ ready, canAct, clearProtectedRoom: () => flushSync(deny), announce: controller.announce, notice: state.notice, membershipChanged: false }}>
    {selection&&presentation!=="withdraw"&&<EditDialog
      key={JSON.stringify([selection.owner,selection.original.id,selection.mode])}
      roomId={roomId} message={presentation==="checking"?selection.original:selectedMessage||selection.original} context={shell.context}
      mode={selection.mode} trigger={selection.trigger} checking={presentation==="checking"}
      limitedAccess={searchState.limited} temporaryAccess={recovering}
      retry={recovering?()=>void searchController.retryContext():
        searchState.historical&&searchState.window&&!searchState.contextBusy?()=>void searchController.refreshWindow():undefined}
      refresh={refreshEdit} close={()=>setSelection(null)}
      onExpired={()=>{setExpiredEdit(selection.original.id);setSelection(null);}}/>}
    {expiredEdit&&ready&&<p role="alert">The time to edit this message has ended.</p>}
    {!ready && <div role="status" className="mx-auto max-w-xl space-y-4 px-5 py-12"><h1 className="text-2xl font-semibold">Room chat</h1><p>{state.access === "temporary" ? state.error || "We couldn't check room access just now. Your unsent text has been kept in this tab." : "Checking your room access…"}</p><Button type="button" className="min-h-11" onClick={() => void verifySession()}>Check access again</Button><a className="block py-2 text-sm underline" href={backHref}>Back to Chat Rooms</a></div>}
    <div ref={protectedContent} hidden={!ready} inert={!ready} aria-hidden={!ready ? true : undefined}>
      {room && <section className={`mx-auto flex h-[calc(100dvh-5.25rem)] min-h-0 max-w-7xl flex-col ${pinsEnabled&&pins.items.length?"gap-1.5":"gap-3"} px-3 py-3 sm:px-6 sm:py-5 lg:h-[calc(100dvh-7rem)]`} aria-label="Room chat workspace">
        <header className={`${pinsEnabled&&pins.items.length?"max-h-[16%]":room.repliesEnabled?"max-h-[30dvh]":"max-h-[38dvh]"} shrink-0 space-y-3 overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card p-3 sm:p-5`}>
          <Button ref={searchTrigger} type="button" variant="outline" className="min-h-11" disabled={!searchReady} onClick={()=>{setPeopleOpen(false);searchController.open();}}><Search className="size-4" aria-hidden="true" />Search messages</Button>
          <div className="flex min-w-0 flex-col items-start justify-between gap-3 sm:flex-row"><div className="min-w-0 flex-1">{typeof IntersectionObserver === "function"
            ? <Link prefetch={false} href={backHref} className={backClass}>{backLabel}</Link>
            : <a href={backHref} className={backClass}>{backLabel}</a>}<h1 className="break-words text-xl leading-tight font-semibold [overflow-wrap:anywhere] sm:text-2xl">{room.name}</h1><p className="mt-1 break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{[room.subject, room.educationLevel].filter(Boolean).join(" · ") || "Group discussion"}</p></div><Button type="button" variant="outline" className="min-h-11 shrink-0 self-start" disabled={state.sending || state.historyLoading} onClick={() => run("newer", controller.refresh)}><RefreshCw className="size-4" aria-hidden="true" /><span>Refresh messages</span></Button></div>
          <div className="flex flex-wrap items-center justify-between gap-2"><p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Users className="size-4" aria-hidden="true" />{room.activeMembers} of {room.maxMembers} members<span className="ml-2 rounded-full border px-2 py-0.5 capitalize">{room.status}</span></p><details className="group w-full rounded-lg border border-border bg-secondary/35 p-2.5"><summary className="min-h-7 cursor-pointer text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2">Room information</summary><div className="space-y-3 pt-3 text-sm leading-relaxed"><p className="break-words whitespace-pre-wrap [overflow-wrap:anywhere]">{room.description || "No description provided."}</p><dl className="grid gap-3 sm:grid-cols-2"><div><dt className="text-xs text-muted-foreground">Subject</dt><dd>{room.subject || "General discussion"}</dd></div><div><dt className="text-xs text-muted-foreground">Education level</dt><dd>{room.educationLevel || "All levels"}</dd></div><div><dt className="text-xs text-muted-foreground">Membership capacity</dt><dd>{room.activeMembers} of {room.maxMembers} members</dd></div><div><dt className="text-xs text-muted-foreground">Visibility</dt><dd className="capitalize">{room.visibility.replaceAll("_", " ")}</dd></div><div><dt className="text-xs text-muted-foreground">Posting permissions</dt><dd>{room.postingMode === "all_members" ? "All members" : room.postingMode === "owner_only" ? "Room owner only" : "Tutor and moderators"}</dd></div></dl><div><h2 className="font-semibold">Room rules</h2><p className="mt-1 break-words whitespace-pre-wrap [overflow-wrap:anywhere]">{room.rules || "No additional room rules have been provided."}</p></div><div className="flex flex-wrap gap-3">{room.canManage && <Button asChild variant="outline" className="min-h-11"><a href={`/tutor/chat-rooms/${room.id}`}>Manage room</a></Button>}{room.canLeave && shell.departure && <LeaveRoomButton roomId={roomId} roomName={room.name} token={shell.departure.leaveToken} moderator={shell.departure.moderator} requiresInvitation={room.visibility !== "public"} returnHref={departureHref} />}</div></div></details></div>
          {occupancyEligible && <RoomOnlineButton occupancy={occupancy} open={peopleOpen} onClick={() => changePeopleOpen(!peopleOpen)} trigger={peopleTrigger} />}
          {room.bookmarksEnabled&&<a href={savedMessagesHref} target="_blank" rel="noopener" data-room-pin-action
            className="inline-flex min-h-11 items-center gap-2 rounded px-2 text-sm font-medium underline underline-offset-4">
            <Bookmark aria-hidden="true" className="size-4"/>Saved messages<span className="sr-only"> (opens in a new tab)</span>
          </a>}
          <RoomNotificationSettings roomId={roomId} enabled={ready} />
          {room.canManageMembers && <a href={`/chat-rooms/${roomId}/members/manage`} className="inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4">Manage members</a>}
          {room.canModerateMessages && <a href={`/chat-rooms/${roomId}/moderation`} className="inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-4">Review message reports</a>}
          <div className="flex flex-wrap items-center gap-2" aria-label="Room unread messages">
            {unreadState.unread && unreadState.unread.count !== "0" && <><span role="status" className="text-xs font-medium">{unreadState.unread.count} unread {unreadState.unread.count === "1" ? "message" : "messages"}</span><Button type="button" variant="outline" className="min-h-11" disabled={unreadState.busy || state.historyLoading || state.sending} onClick={() => void goToUnread()}>Go to unread messages</Button></>}
            <Button type="button" variant="outline" className="min-h-11" disabled={unreadState.busy || !unreadState.unread?.readToken || unreadState.unread.count === "0"} onClick={() => void markAllRead()}>Mark all as read</Button>
            {unreadState.error && <p role="status" className="w-full text-xs text-muted-foreground">{unreadState.error}</p>}
          </div>
        </header>
        {bookmarksEnabled&&(bookmarks.feedback||bookmarks.failed||bookmarks.readBlocked||bookmarks.sendBlocked)&&
          <div role="status" data-room-pin-action className="text-sm">
            {bookmarks.feedback} {(bookmarks.readBlocked||bookmarks.sendBlocked)&&"Please wait before trying bookmarks again."}
            {bookmarks.failed&&<button type="button" className="min-h-11 underline" disabled={bookmarks.readBlocked} onClick={bookmarkController.retry}>Retry bookmarks</button>}
          </div>}
        {reactionsEnabled&&<ReactionStatus state={reactionState} controller={reactionController}/>}
        {pinsEnabled&&<div data-room-pin-action className="max-h-[21%] shrink-0 overflow-y-auto overscroll-contain has-[p:only-child:empty]:hidden">
          <RoomPins pins={pins} controller={pinController} view={originalNavigation}/>
        </div>}
        <div className="flex min-h-0 flex-1 gap-3">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        <div className={`relative flex ${pinsEnabled&&pins.items.length?"min-h-0":room.repliesEnabled?"min-h-24":"min-h-0"} flex-1 flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm`}>
          <div ref={history} role="region" aria-label="Room message history" tabIndex={0} className={`min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 focus-visible:outline-2 focus-visible:outline-inset sm:p-5 ${searchState.selectedId?'[&_article:focus]:outline-2 [&_article:focus]:outline-beacon-gold':''}`} onPointerDown={()=>searchController.resumeReading()} onKeyDown={()=>searchController.resumeReading()} onScroll={() => { const element = history.current; if (element) setJump(element.scrollHeight - element.scrollTop - element.clientHeight > 90); }}>
            {searchState.historical&&<div className="space-y-2">
              <p role="status" className="text-sm">{searchState.contextBusy?"Checking historical message access…":
                recovering?"Message access could not be checked. Try again when available.":
                searchState.window?"Historical messages. Return to latest to resume live reading.":
                "The selected message is unavailable. Return to latest or search again."}</p>
              {searchState.contextRefreshed&&<p role="status" className="text-sm">Your message context has been refreshed because the previous view expired.</p>}
              {!searchState.window&&!searchState.contextBusy&&<Button type="button" variant="outline" className="min-h-11"
                disabled={searchState.limited||!searchReady} onClick={()=>void searchController.retryContext()}>Check message access</Button>}
              <Button type="button" variant="outline" className="min-h-11" disabled={state.historyLoading} onClick={()=>void returnToLatest()}>Return to latest messages</Button>
            </div>}
            {searchState.readPaused&&!searchState.historical&&!searchState.open&&<div className="space-y-2"><p className="text-xs text-muted-foreground">Search hasn’t marked messages as read. Resume live reading when you’re ready.</p><Button type="button" variant="outline" className="min-h-11" onPointerDown={event=>event.stopPropagation()} onKeyDown={event=>event.stopPropagation()} onClick={()=>void returnToLatest()}>Resume live reading</Button></div>}
            {searchState.contextBusy&&!searchState.historical&&<p role="status" className="text-sm">Checking historical message access…</p>}
            {searchState.limited&&!searchState.open&&<p role="status" className="text-sm">Please wait before loading message context. Actions become available after the cooldown; nothing retries automatically.</p>}
            {quoteNotice&&!searchState.open&&<p role="status" className="text-sm">{quoteNotice}</p>}
            {searchState.window?.olderCursor&&<Button type="button" variant="outline" className="min-h-11" disabled={searchState.contextBusy||searchState.limited} onClick={()=>{setSelection(null);void searchController.view(searchState.window!.targetId,searchState.window!.olderCursor!,false,!!savedTarget.current);}}>Earlier context messages</Button>}
            {!searchState.historical&&state.olderCursor && <div className="text-center"><Button type="button" variant="outline" className="min-h-11" disabled={state.sending || state.historyLoading} onClick={() => run("older", controller.older)}>Load older messages</Button></div>}
            {!searchState.historical&&!state.messages.length && !state.ownMessages.length && <p className="py-10 text-center text-sm text-muted-foreground">No messages are available in your current history.</p>}
            <UnreadDividerViewport reactionItems={reactionsEnabled?reactionState.items:undefined} history={history} boundary={searchState.historical?null:visibleUnreadBoundary} ready={ready} revision={state.revision}><RoomMessageHistory files={message=>searchReady&&state.quotesReady&&currentEditProjection(message,editGeneration)?
              message.attachments?.map(file=><FileCard key={file.id} description={message.body} card={file} roomId={roomId} context={shell.context}/>):null} savedIds={new Set([...bookmarks.byId.values()].filter(item=>item.saved).map(item=>item.id))} pinnedIds={pinnedIds} messages={displayedMessages}
              reactions={message=>{
                const item=reactionState.byId.get(message.id);
                return item&&<ReactionControls item={item} busy={reactionState.busy||reactionState.sendBlocked}
                  choose={code=>{if(canAct())void reactionController.choose(message.id,code);}}/>;
              }} clock={clock} provisionalIds={searchState.historical?undefined:new Set(state.ownMessages.map(m=>m.id))} firstUnreadId={searchState.historical?null:visibleUnreadBoundary} actions={renderMessageActions} ownActions={renderMessageActions} viewOriginal={originalNavigation} /></UnreadDividerViewport>
            {searchState.window?.newerCursor&&<Button type="button" variant="outline" className="min-h-11" disabled={searchState.contextBusy||searchState.limited} onClick={()=>{setSelection(null);void searchController.view(searchState.window!.targetId,searchState.window!.newerCursor!,false,!!savedTarget.current);}}>Later context messages</Button>}
            {!searchState.historical&&state.hasMoreNewer && <div className="text-center"><Button type="button" variant="outline" className="min-h-11" disabled={state.sending || state.historyLoading} onClick={() => run("newer", controller.refresh)}>Load newer messages</Button></div>}
          </div>
          {(jump || state.hasMoreNewer || state.livePending) && <Button type="button" variant="secondary" className="absolute right-4 bottom-3 min-h-11 shadow-md" disabled={state.sending || state.historyLoading} onClick={jumpToLatest}><ArrowDown className="size-4" aria-hidden="true" />Jump to latest</Button>}
        </div>
        <div className={`${pinsEnabled&&pins.items.length?"max-h-[calc(100%-4rem)] overflow-y-auto overscroll-contain":room.repliesEnabled?"max-h-[40dvh] overflow-y-auto overscroll-contain":""} shrink-0 ${pinsEnabled&&pins.items.length?"space-y-1":"space-y-2"} rounded-2xl border border-border bg-card p-3 sm:p-4`}>
          <div role="status" aria-live="polite" className="text-xs text-muted-foreground">{state.error || state.notice}</div>
          {sendCoolingDown && <p role="status" className="text-xs text-muted-foreground">Sending is paused briefly. Your text is kept here; choose Send message when sending becomes available.</p>}
          <RejectedMessageRecovery attempts={state.rejected} limit={maximumRejectedMessages} restore={id => { if (canAct() && controller.restoreRejected(id)) textarea.current?.focus({ preventScroll: true }); }} copy={id => { void copyRejected(id); }} dismiss={id => { if (canAct()) controller.dismissRejected(id); }} />
          {state.failed.length > 0 && <div role="group" aria-label="Unconfirmed messages" aria-describedby="room-unconfirmed-help" className="max-h-40 space-y-2 overflow-y-auto"><p id="room-unconfirmed-help" className="text-xs text-muted-foreground">These messages may already have been saved. Dismiss reminder removes the reminder only and does not delete a saved message.</p>{state.failed.map(attempt => <div key={attempt.id} className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border p-2"><p className="min-w-0 flex-1 truncate text-xs">{attempt.body}</p><Button type="button" variant="outline" className="min-h-11 shrink-0" disabled={state.sending || state.historyLoading || sendCoolingDown || !room.canSend || (!!attempt.attachmentIds?.length && !room.attachmentLimits)} onClick={() => { typing.stop(); run("sent", () => controller.retry(attempt.id)); }}>Retry message</Button><Button type="button" variant="ghost" className="min-h-11 shrink-0" onClick={() => controller.dismissFailed(attempt.id)}>Dismiss reminder</Button></div>)}</div>}
          <RoomTypingIndicator wording={typing.wording} announcement={typing.announcement} />
          {room.postingMute && <p data-room-posting-status role="status" aria-live="polite" className="rounded-xl bg-secondary p-3 text-sm leading-relaxed">{room.postingMute.muted ? participantPostingMuteNotice(room.postingMute) : room.canSend ? "Posting is available. Nothing is sent automatically." : "Posting is unavailable under the current room permissions."}</p>}
          {(state.replyTarget||state.replyInvalidated)&&<div role="region" aria-label="Reply preview" aria-live="polite" className="flex min-w-0 items-start justify-between gap-2 rounded-xl border-l-4 border-beacon-gold bg-secondary/65 p-3">
            <div className={pinsEnabled&&pins.items.length?"max-h-12 min-w-0 overflow-y-auto text-sm":"min-w-0 text-sm"}>{state.replyTarget?<><p className="break-words font-semibold [overflow-wrap:anywhere]">Replying to {state.replyTarget.displayName}</p><blockquote className="break-words text-xs [overflow-wrap:anywhere]">{state.replyTarget.preview}</blockquote></>:<p>Original message unavailable. Choose another message or cancel the reply before sending.</p>}</div>
            <Button type="button" variant="ghost" className="size-11 shrink-0 p-0" aria-label="Cancel reply" onClick={cancelReply}><X aria-hidden="true" className="size-4" /></Button>
          </div>}
          {room.canSend ? <form className="relative min-w-0" onDrop={files.drop} onDragOver={event=>{if(files.button&&event.dataTransfer.types.includes("Files"))event.preventDefault();}} onSubmit={event => { event.preventDefault(); picker.close();send(); }}>{picker.content}{files.cards}<label htmlFor="room-message" className="mb-1.5 block text-sm font-semibold">Message</label><div className="flex items-end gap-2">{files.button}<textarea onPaste={files.paste} id="room-message" ref={textarea} rows={2} maxLength={20000} value={state.draft} {...picker.attributes} onChange={event => {changeDraft(event.target.value,event.nativeEvent);if(!composing.current)picker.lookup(event.currentTarget);}} onCompositionStart={() => { picker.close();composing.current = true; }} onCompositionEnd={event => { const value = event.currentTarget.value; const changed = composing.current && value !== controller.getSnapshot().draft; composing.current = false; if (changed) changeDraft(value); picker.lookup(event.currentTarget); }} onKeyDown={event => { if(composing.current||event.nativeEvent.isComposing||event.keyCode===229)return;if(picker.key(event)){event.preventDefault();return;} if(event.key === "Escape" && !composing.current && !event.nativeEvent.isComposing && event.keyCode !== 229 && (state.replyTarget || state.replyInvalidated)){event.preventDefault();cancelReply();return;} if (event.key === "Enter" && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); send(); } }} placeholder="Write a message…" className="min-h-12 min-w-0 flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-base leading-relaxed focus-visible:outline-2 focus-visible:outline-offset-2" aria-describedby="room-message-help" /><Button type="submit" aria-label={state.sending ? "Sending…" : "Send message"} aria-busy={state.sending} className="min-h-12 min-w-12 shrink-0 px-3 sm:px-5" disabled={state.sending || state.historyLoading || sendCoolingDown || rejectedLimitReached || state.replyInvalidated || state.mentionsInvalidated || !!picker.limitError || files.busy || (!state.draft.trim()&&!files.ids.length) || count > 10000}><Send className="size-4" aria-hidden="true" /><span className="hidden min-[375px]:inline">{state.sending ? "Sending…" : "Send message"}</span></Button></div><p id="room-message-help" className="mt-2 flex flex-wrap justify-between gap-1 text-[11px] text-muted-foreground"><span>Enter to send · Shift + Enter for a new line</span>{room.mentionsEnabled && !state.mentionsInvalidated && <span>{picker.allowed?"Type @ to mention a recent participant":"Mentions need a verified live connection"}</span>}<span>{count.toLocaleString("en-GB")}/10,000</span></p></form> : <div className="space-y-2">{!room.postingMute?.muted && <p role="status" className="rounded-xl bg-secondary p-3 text-sm leading-relaxed">{room.readOnlyMessage || "This room is read only."}</p>}{state.draft && <div><label htmlFor="room-readonly-draft" className="block text-sm font-semibold">Unsent draft</label><textarea id="room-readonly-draft" ref={textarea} readOnly value={state.draft} rows={2} aria-describedby="room-readonly-draft-help" className="mt-1 w-full resize-y rounded-xl border border-input bg-background px-3 py-2 text-base" /><p id="room-readonly-draft-help" className="mt-1 text-xs text-muted-foreground">Your current draft is kept here for selection and copying. Posting is unavailable.</p></div>}</div>}
          <p role="status" aria-live="polite" className="text-[10px] text-muted-foreground">{liveStatus}</p>
        </div>
        </div>
        <RoomParticipantsPanel occupancy={occupancy} open={peopleOpen} ready={occupancyEligible} changeOpen={changePeopleOpen} trigger={peopleTrigger} />
        <RoomSearchPanel controller={searchController} ready={searchReady} trigger={searchTrigger} view={result=>void viewSearchResult(result)} focusSelection={focusSearchTarget} />
        </div>
      </section>}
    </div>
  </DirectorySessionActionsContext.Provider>;
}

export function RoomChatUnavailable({ href = "/chat-rooms" }: { href?: string }) {
  return <section className="mx-auto max-w-3xl space-y-5 px-5 py-12"><h1 className="text-2xl font-semibold">Room chat unavailable</h1><p className="text-sm text-muted-foreground">This room is unavailable or you no longer have access.</p><Button asChild variant="outline" className="min-h-11"><a href={href}>Back to Chat Rooms</a></Button></section>;
}
