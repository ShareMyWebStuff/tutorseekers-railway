"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useRouter, useSearchParams } from "next/navigation";
import { Archive, ArrowLeft, MoreHorizontal, RefreshCw, RotateCcw, ShieldCheck } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { authClient } from "../../lib/auth-client";
import type { MessagingCreateResponse, MessagingFolder } from "../../../shared/messaging";
import { createMessagingClient } from "../../lib/messaging/client/api";
import { isAbort, MessagingClientError, safeErrorMessage, unavailableError } from "../../lib/messaging/client/errors";
import { participantNames, roleLabel } from "../../lib/messaging/client/formatting";
import { capabilityIdentity } from "../../lib/messaging/client/capabilities";
import { createDraftSelectionRetention } from "../../lib/messaging/client/draft-selection";
import { subscribeLocalAuthInvalidation } from "../../components/realtime/auth-invalidation";
import { useConversations } from "../../hooks/messaging/use-conversations";
import { useConversation } from "../../hooks/messaging/use-conversation";
import { useMessageDrafts } from "../../hooks/messaging/use-message-drafts";
import { useRequestScope } from "../../hooks/messaging/use-request-scope";
import { useCooldown } from "../../hooks/messaging/use-cooldown";
import { useUnreadMessageCount } from "../../hooks/messaging/use-unread-count";
import { useMessagingRealtime } from "../../hooks/messaging/use-messaging-realtime";
import { useConversationTyping } from "../../hooks/messaging/use-conversation-typing";
import { useConversationPresence } from "../../hooks/messaging/use-conversation-presence";
import { useMessagingRecovery } from "../../components/messaging/recovery-bindings";
import { useAppliedMessageReceipts, useMessageReceipts } from "../../hooks/messaging/use-message-receipts";
import { submissionFailure } from "../../lib/messaging/client/submission-status";
import type { MessagingReceiptWitness } from "../../../shared/messaging-receipts";
import { ConversationList } from "../../components/messaging/conversation-list";
import { MessageHistory } from "../../components/messaging/message-history";
import { NewMessageDialog } from "../../components/messaging/new-message-dialog";
import { ReplyComposer } from "../../components/messaging/reply-composer";
import { TypingIndicator } from "../../components/messaging/typing-indicator";
import { PresenceIndicator } from "../../components/presence/presence-indicator";
import { EmptyState, MemberAvatar, MessagingSkeleton } from "../../components/messaging/common";
import { Button } from "../../components/ui/button";

type MemberSession = { user: { id: string; name: string }; session: { id: string } };

function RecoveryStatus({ status, onRetry }: { status: "idle" | "checking" | "recovering" | "unavailable"; onRetry(): void }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => { if (status === "idle") return; const timer = setTimeout(() => setVisible(true), 1_200); return () => clearTimeout(timer); }, [status]);
  if (!visible || status === "idle") return null;
  return <div className="mb-3 flex flex-wrap items-center gap-3"><p role="status" className="text-sm text-muted-foreground">{status === "unavailable" ? "We couldn’t update your messages. Try again." : "Checking for new messages…"}</p>{status === "unavailable" && <Button type="button" variant="outline" onClick={onRetry} className="min-h-11 px-4">Retry message update</Button>}</div>;
}

export default function MessagesWorkspace() {
  const authentication = authClient.useSession();
  const router = useRouter();
  const [suspended, setSuspended] = useState(false);
  const [resumeError, setResumeError] = useState(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const resumeRequired = useRef(false);
  const suspendedNow = useRef(false);
  const observedSession = useRef(authentication.data);
  const retrySession = useRef<() => void>(() => undefined);
  const refetch = useRef(authentication.refetch);
  useLayoutEffect(() => { refetch.current = authentication.refetch; observedSession.current = authentication.data; }, [authentication.data, authentication.refetch]);
  useLayoutEffect(() => {
    const ownerGeneration = generation;
    mounted.current = true;
    const revalidate = () => {
      const expected = ++generation.current;
      void authClient.getSession({ query: { disableCookieCache: true } }).then(async (response) => {
        if (!mounted.current || generation.current !== expected) return;
        if (response.error || !response.data) { setSuspended(true); if (!response.error || response.error.status === 401 || response.error.status === 403) router.replace("/account"); else setResumeError(true); return; }
        if (response.data.user.id !== observedSession.current?.user.id || response.data.session.id !== observedSession.current?.session.id) await refetch.current({ query: { disableCookieCache: true } });
        if (mounted.current && generation.current === expected) { resumeRequired.current = false; suspendedNow.current = false; setResumeError(false); setSuspended(false); }
      }).catch(() => { if (mounted.current && generation.current === expected) setResumeError(true); });
    };
    retrySession.current = revalidate;
    const dispose = subscribeLocalAuthInvalidation((action) => {
      if (action === "suspend") { generation.current++; suspendedNow.current = true; flushSync(() => setSuspended(true)); return; }
      // The existing application provider owns routine session synchronization.
      // Only recovery of private workspace state needs another confirmation.
      if (suspendedNow.current) revalidate();
    });
    if (resumeRequired.current) revalidate();
    return () => { mounted.current = false; ownerGeneration.current++; resumeRequired.current = true; retrySession.current = () => undefined; setSuspended(true); dispose(); };
  }, [router]);
  const authenticationLost = useCallback(() => {
    generation.current++;
    suspendedNow.current = true;
    flushSync(() => setSuspended(true));
    void refetch.current({ query: { disableCookieCache: true } }).catch(() => undefined);
    router.replace("/account");
  }, [router]);
  const session = authentication.error?.status === 401 || authentication.error?.status === 403 ? null : authentication.data;
  if (suspended || !session) return <div className="mx-auto w-full max-w-[1450px] px-4 py-6 sm:px-6"><h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Messages</h1><div className="mt-5 rounded-xl border border-border bg-white">{resumeError || authentication.error && authentication.error.status !== 401 && authentication.error.status !== 403 ? <div className="flex min-h-72 flex-col items-center justify-center gap-4 p-6 text-center"><p role="alert" className="text-sm">We could not confirm your session. Please try again.</p><Button type="button" variant="outline" className="min-h-11 px-4" onClick={() => { setResumeError(false); retrySession.current(); }}>Retry session check</Button></div> : <MessagingSkeleton />}</div></div>;
  return <WorkspaceSession key={JSON.stringify([session.user.id, session.session.id])} session={session} onAuthenticationLost={authenticationLost} />;
}

export function WorkspaceSession({ session, onAuthenticationLost }: { session: MemberSession; onAuthenticationLost(): void }) {
  const { refresh: refreshUnreadCount } = useUnreadMessageCount();
  const recovery = useMessagingRecovery();
  const searchParams = useSearchParams();
  const selectedId = searchParams.get("conversation");
  const selected = useRef(selectedId);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusCreated = useRef<string | null>(null);
  useLayoutEffect(() => { selected.current = selectedId; }, [selectedId]);
  const api = useMemo(() => createMessagingClient({ userId: session.user.id, sessionId: session.session.id }), [session.session.id, session.user.id]);
  const [folder, setFolder] = useState<MessagingFolder>("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => { const timer = setTimeout(() => setDebouncedSearch(search.trim()), 300); return () => clearTimeout(timer); }, [search]);
  const [announcement, setAnnouncement] = useState("");
  const [unavailableNotice, setUnavailableNotice] = useState(false);
  const [workspaceDenied, setWorkspaceDenied] = useState(false);
  const [sendError, setSendError] = useState<{ id: string; text: string; clientMessageId?: string } | null>(null);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [replyCheckingId, setReplyCheckingId] = useState<string | null>(null);
  const [ownSentMessage, setOwnSentMessage] = useState<{ conversationId: string; messageId: string } | null>(null);
  const [archiving, setArchiving] = useState(false);
  const sending = useRef(false);
  const sendingConversation = useRef<string | null>(null);
  const [draftSelection] = useState(createDraftSelectionRetention);
  useLayoutEffect(() => () => draftSelection.discard(), [draftSelection]);
  const archivingNow = useRef(false);
  const cooldown = useCooldown();
  const drafts = useMessageDrafts();
  const { request, cancel } = useRequestScope();
  const clearDraft = drafts.clear;
  const discardDraftOperations = useCallback((id?: string) => {
    draftSelection.discard(id);
    if (sendingConversation.current && (!id || sendingConversation.current === id)) cancel("reply");
  }, [cancel, draftSelection]);
  const captureDraftSelection = useCallback((ids: readonly string[]) => {
    const id = selected.current;
    const element = document.activeElement;
    if (id && ids.includes(id) && element instanceof HTMLTextAreaElement && element.closest('form[aria-label="Reply"]')) draftSelection.capture(id, element);
  }, [draftSelection]);
  const revokeCurrent = useRef<(id: string) => void>(() => undefined);
  const invalidateInbox = useRef<() => void>(() => undefined);
  const navigate = useCallback((id: string | null) => {
    selected.current = id;
    setUnavailableNotice(false);
    const path = id ? `/messages?conversation=${encodeURIComponent(id)}` : "/messages";
    if (`${window.location.pathname}${window.location.search}` !== path) window.history.pushState(null, "", path);
  }, []);
  const revokeAll = useCallback(() => { discardDraftOperations(); cancel("reply"); cancel("archive"); cancel("read"); invalidateInbox.current(); clearDraft(); if (selected.current) { revokeCurrent.current(selected.current); selected.current = null; navigate(null); } setWorkspaceDenied(true); setAnnouncement("Messaging access changed. Refresh messages to check availability."); }, [cancel, clearDraft, discardDraftOperations, navigate]);
  const errorHandler = useCallback((error: unknown) => { if (error instanceof MessagingClientError && error.status === 401) onAuthenticationLost(); }, [onAuthenticationLost]);
  const inbox = useConversations(api, folder, debouncedSearch, errorHandler, revokeAll, recovery.boundaryReady);
  useLayoutEffect(() => { invalidateInbox.current = inbox.invalidate; }, [inbox.invalidate]);
  const removeConversation = inbox.remove;
  const refreshInbox = inbox.refresh;
  const lostAccess = useCallback((id: string) => {
    discardDraftOperations(id); clearDraft(id); removeConversation(id); revokeCurrent.current(id); refreshUnreadCount();
    if (selected.current === id) {
      cancel("reply"); cancel("archive"); cancel("read"); selected.current = null;
      navigate(null); setUnavailableNotice(true); setAnnouncement(""); refreshInbox();
    }
  }, [cancel, clearDraft, discardDraftOperations, navigate, refreshInbox, refreshUnreadCount, removeConversation]);
  const history = useConversation(api, selectedId, errorHandler, lostAccess, recovery.boundaryReady);
  const receipts = useMessageReceipts({ api, selectedId, inbox, history, onError: errorHandler });
  const recovered = useCallback(() => setWorkspaceDenied(false), []);
  const messagingRealtime = useMessagingRealtime({ api, selectedId, inbox, history, receipts, drafts, onBeforeDraftCheck: captureDraftSelection, onDraftDiscarded: discardDraftOperations, onLostAccess: lostAccess, onError: errorHandler, onUnavailable: revokeAll, onRecovered: recovered });
  useAppliedMessageReceipts(receipts, history, selectedId, workspaceDenied || messagingRealtime.historyAccessMasked || messagingRealtime.pendingDraftAccess);
  useLayoutEffect(() => { if (history.id === selectedId && !history.unavailable) for (const message of history.messages) if (message.sender.isCurrentUser && message.clientMessageId) drafts.completeSubmission(message.conversationId, message.clientMessageId, message.body); }, [drafts, history.id, history.messages, history.unavailable, selectedId]);
  const typing = useConversationTyping({ owner: api, conversationId: selectedId,
    participants: history.conversation?.id === selectedId ? history.conversation.participants : [],
    permitted: !!selectedId && history.conversation?.id === selectedId && history.conversation.canReply && !workspaceDenied && !history.unavailable &&
      !messagingRealtime.historyAccessMasked && !messagingRealtime.pendingDraftAccess && !drafts.isPending(selectedId) && replyCheckingId !== selectedId && !sendingId });
  const onVisiblePresence = useConversationPresence(history.conversation?.id === selectedId && history.conversation.canReply && !messagingRealtime.pendingDraftAccess && !messagingRealtime.historyAccessMasked ? selectedId : null);
  useLayoutEffect(() => { revokeCurrent.current = history.revoke; }, [history.revoke]);
  useLayoutEffect(() => { if (history.conversation?.id === focusCreated.current && !history.loading) { heading.current?.focus({ preventScroll: true }); focusCreated.current = null; } }, [history.conversation?.id, history.loading]);
  const retryPendingDrafts = () => { messagingRealtime.revalidateDrafts(drafts.ids().filter(drafts.isPending)); if (selectedId && messagingRealtime.pendingDraftAccess) messagingRealtime.invalidateConversation(selectedId); };
  const refresh = () => { retryPendingDrafts(); if (recovery.available) recovery.refresh({ full: true, access: true }); else { inbox.refresh(); if (selectedId) history.refresh(); } setAnnouncement("Checking for new messages."); };
  const onCreated = (result: MessagingCreateResponse) => { focusCreated.current = result.conversation.id; messagingRealtime.invalidateConversation(result.conversation.id); navigate(result.conversation.id); setAnnouncement("Message sent. Your new conversation is ready."); };
  const send = async () => {
    if (!selectedId || history.conversation?.canReply !== true || messagingRealtime.pendingDraftAccess || drafts.isPending(selectedId) || !drafts.matchesGeneration(selectedId, history.conversation.readAccessGeneration) || replyCheckingId === selectedId || sending.current || cooldown.blocked) return;
    const id = selectedId;
    const submission = drafts.submission(id);
    if (submission.body !== drafts.get(id, history.conversation.readAccessGeneration)) return;
    if (!submission.body.trim()) return;
    typing.stop();
    sending.current = true; sendingConversation.current = id; setSendingId(id); setSendError(null);
    try {
      const response = await request("reply", (signal) => api.send(id, submission, signal));
      drafts.completeSubmission(id, submission.clientMessageId, submission.body);
      if (selected.current === id) { history.append(response.message); setOwnSentMessage({ conversationId: id, messageId: response.message.id }); }
      messagingRealtime.invalidateConversation(id); setAnnouncement("Reply sent.");
    } catch (error) {
      if (!isAbort(error)) {
        errorHandler(error);
        if (unavailableError(error)) {
          setSendError({ id, text: "Your message was not sent. Please check reply availability before trying again." });
          setReplyCheckingId(id);
          try { await messagingRealtime.refreshConversationPermissions(id); }
          catch (failure) { if (!isAbort(failure)) errorHandler(failure); }
          finally { setReplyCheckingId(null); }
        } else { const failure = submissionFailure(error); setSendError({ id, clientMessageId: submission.clientMessageId, text: failure.status === "unconfirmed" ? failure.label : `${failure.label} ${safeErrorMessage(error)}` }); if (error instanceof MessagingClientError && error.status === 429) cooldown.begin(error.retryAfterMs); }
      }
    } finally { sending.current = false; sendingConversation.current = null; setSendingId(null); }
  };
  const archive = async () => {
    if (!selectedId || !history.conversation || messagingRealtime.historyAccessMasked || archivingNow.current) return;
    const id = selectedId;
    const archived = !history.conversation.archived;
    archivingNow.current = true; setArchiving(true);
    try {
      const result = await request("archive", (signal) => api.archive(id, archived, signal));
      if ((folder === "archived") !== result.archived) inbox.remove(id);
      messagingRealtime.invalidateConversation(id); if (selected.current === id) navigate(null);
      setAnnouncement(result.archived ? "Conversation archived." : "Conversation restored.");
    } catch (error) { if (!isAbort(error)) { errorHandler(error); if (unavailableError(error)) { lostAccess(id); } else setSendError({ id, text: safeErrorMessage(error) }); } }
    finally { archivingNow.current = false; setArchiving(false); }
  };
  const updateInboxRead = inbox.updateRead;
  const updateHistoryRead = history.updateRead;
  const read = useCallback(async (sequence: string, proofs?: readonly MessagingReceiptWitness[]) => {
    if (!selectedId || messagingRealtime.historyAccessMasked) return null;
    const id = selectedId;
    try {
      const response = await request("read", (signal) => api.read(id, sequence, signal, proofs));
      refreshUnreadCount();
      updateInboxRead(id, response.unreadCount, response.lastReadSequence);
      if (selected.current !== id) return null;
      updateHistoryRead(response);
      return response;
    } catch (error) { if (!isAbort(error)) { errorHandler(error); if (unavailableError(error)) { lostAccess(id); } } return null; }
  }, [api, errorHandler, lostAccess, messagingRealtime.historyAccessMasked, refreshUnreadCount, request, selectedId, updateHistoryRead, updateInboxRead]);
  const conversation = history.conversation;
  const pendingDraftAccess = !!conversation && (messagingRealtime.pendingDraftAccess || drafts.isPending(conversation.id));
  const visibleDraft = conversation && !pendingDraftAccess ? drafts.get(conversation.id, conversation.readAccessGeneration) : "";
  const draftConversationId = conversation?.id;
  const draftReadGeneration = conversation?.readAccessGeneration;
  useLayoutEffect(() => {
    if (!draftConversationId || draftReadGeneration === undefined || drafts.isPending(draftConversationId) || !drafts.ids().includes(draftConversationId)) return;
    // Fresh selected HTTP metadata also detects a missed generation change.
    // It must never unhide a draft already awaiting a newer permission check.
    const token = drafts.beginVerification([draftConversationId]);
    const result = drafts.completeVerification(token, [{ conversationId: draftConversationId, canRead: true, readAccessGeneration: draftReadGeneration }]);
    for (const id of result.discarded) discardDraftOperations(id);
  }, [draftConversationId, draftReadGeneration, drafts, discardDraftOperations]);
  useLayoutEffect(() => {
    draftSelection.restore(selectedId, pendingDraftAccess, document.activeElement);
  }, [draftSelection, pendingDraftAccess, selectedId, visibleDraft]);
  const previousPermission = useRef<{ id: string; canReply: boolean } | null>(null);
  useEffect(() => {
    const previous = previousPermission.current;
    if (conversation && previous?.id === conversation.id && !previous.canReply && conversation.canReply) setAnnouncement("Replies are available in this conversation.");
    previousPermission.current = conversation ? { id: conversation.id, canReply: conversation.canReply } : null;
  }, [conversation]);
  const name = conversation ? participantNames(conversation.participants) : "";
  const capabilities = inbox.capabilities;
  const historyAccessMasked = messagingRealtime.historyAccessMasked;
  const sendConfirmed = !!sendError?.clientMessageId && history.messages.some((message) => message.sender.isCurrentUser && message.clientMessageId === sendError.clientMessageId);
  const visibleInboxItems = historyAccessMasked ? inbox.items.map((item) => item.id === selectedId ? { ...item, subject: "Checking conversation access…", participants: [], preview: null } : item) : inbox.items;
  if (workspaceDenied) return <div className="mx-auto w-full max-w-[1450px] px-4 py-6 sm:px-6"><h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Messages</h1><div className="mt-5 flex min-h-72 flex-col items-center justify-center gap-4 rounded-xl border border-border bg-white p-6 text-center"><p role="status" className="text-sm">Messaging access changed. Refresh your messages to check availability.</p><Button type="button" variant="outline" className="min-h-11 px-4" onClick={() => { setWorkspaceDenied(false); refresh(); }}>Refresh messages</Button></div></div>;
  return <div className="mx-auto flex h-[calc(100dvh-11rem)] min-h-[34rem] w-full max-w-[1450px] flex-col px-3 py-2 sm:h-[calc(100dvh-7rem)] sm:min-h-[36rem] sm:px-6 sm:py-6">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3 sm:mb-5"><h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Messages</h1>{capabilities ? <NewMessageDialog key={capabilityIdentity(capabilities)} api={api} capabilities={capabilities} user={session.user} onCreated={onCreated} onError={errorHandler} onUnavailable={revokeAll} /> : <Button type="button" disabled className="min-h-11 px-4">New message</Button>}</div>
    <RecoveryStatus key={recovery.status} status={recovery.status} onRetry={refresh} />
    {capabilities?.message && <p className="mb-4 max-w-3xl text-sm leading-relaxed text-muted-foreground">{capabilities.message}</p>}
    {unavailableNotice && <p role="status" className="mb-4 rounded-lg border border-border bg-white px-4 py-3 text-sm">This conversation is no longer available.</p>}
    <div className="grid min-h-0 max-h-[62rem] min-w-0 flex-1 overflow-hidden rounded-xl border border-border bg-white shadow-[0_1px_3px_rgb(11_43_66_/_0.04)] lg:grid-cols-[minmax(300px,34%)_minmax(0,1fr)]">
      <div className={`min-h-0 min-w-0 flex-col border-border lg:border-r ${selectedId ? "hidden lg:flex" : "flex"}`}><ConversationList items={visibleInboxItems} selectedId={selectedId} folder={folder} search={search} onFolder={setFolder} onSearch={setSearch} onSelect={navigate} onRefresh={refresh} loading={inbox.loading} loadingMore={inbox.loadingMore} loadingNewer={inbox.loadingNewer} nextCursor={inbox.nextCursor} previousCursor={inbox.previousCursor} onLoadMore={() => void inbox.loadMore()} onLoadNewer={() => void inbox.loadNewer()} error={inbox.error} onVisiblePresence={onVisiblePresence} receiptFor={receipts.get} /></div>
      <section aria-label="Selected conversation" className={`min-h-0 min-w-0 flex-col ${selectedId ? "flex" : "hidden lg:flex"}`}>
        {!selectedId ? <EmptyState title="Select a conversation">Choose a conversation to read and reply to messages.</EmptyState> : <>
          <div className="shrink-0 border-b border-border px-4 py-2 lg:hidden"><Button type="button" variant="ghost" onClick={() => navigate(null)} className="min-h-11 gap-2 px-1"><ArrowLeft aria-hidden="true" className="size-4" />Back to messages</Button></div>
          {history.loading && !conversation ? <MessagingSkeleton history /> : history.unavailable ? <EmptyState title="Conversation unavailable">This conversation is no longer available. Return to your messages to choose another conversation.</EmptyState> : history.error && !conversation ? <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center" role="alert"><p className="text-sm">{history.error}</p><Button type="button" variant="outline" className="min-h-11 px-4" onClick={history.refresh}>Retry conversation</Button></div> : conversation ? <>
            <header className="flex shrink-0 items-start gap-2 border-b border-border px-3 py-3 sm:gap-3 sm:px-6 sm:py-4"><span className="hidden sm:block"><MemberAvatar name={historyAccessMasked ? "Conversation" : name} /></span><div className="min-w-0 flex-1"><h2 ref={heading} tabIndex={0} className="max-h-12 overflow-y-auto overscroll-contain rounded-sm break-words pr-1 text-base font-semibold leading-snug outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:max-h-24 sm:text-lg">{historyAccessMasked ? "Conversation" : conversation.subject}</h2>{!historyAccessMasked && <p className="mt-1 break-words text-xs text-muted-foreground">{conversation.participants.map((participant, index) => <span key={participant.userId ?? index}>{index > 0 && " · "}{participant.isCurrentUser ? "You" : participant.name} ({roleLabel(participant.role)}){!participant.isCurrentUser && <PresenceIndicator conversationId={conversation.id} participantId={participant.userId} name={participant.name} enabled={conversation.canReply && !pendingDraftAccess && !historyAccessMasked} />}</span>)}</p>}{!historyAccessMasked && conversation.conversationType === "supervised" && <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-ink-navy/6 px-2 py-1 text-[10px] font-semibold"><ShieldCheck aria-hidden="true" className="size-3" />Supervised conversation</p>}</div><Button type="button" variant="ghost" onClick={refresh} disabled={history.loading} aria-label="Refresh conversation" className="size-11 shrink-0"><RefreshCw aria-hidden="true" className={`size-4 ${history.loading ? "animate-spin motion-reduce:animate-none" : ""}`} /></Button><DropdownMenu.Root><DropdownMenu.Trigger asChild><Button type="button" variant="ghost" aria-label="Conversation options" className="size-11 shrink-0" disabled={archiving || historyAccessMasked}><MoreHorizontal aria-hidden="true" className="size-5" /></Button></DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content sideOffset={5} align="end" className="z-40 min-w-48 rounded-lg border border-border bg-white p-1.5 shadow-lg"><DropdownMenu.Item onSelect={() => void archive()} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-3 text-sm outline-none focus:bg-muted">{conversation.archived ? <RotateCcw aria-hidden="true" className="size-4" /> : <Archive aria-hidden="true" className="size-4" />}{conversation.archived ? "Restore conversation" : "Archive conversation"}</DropdownMenu.Item></DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root></header>
            {history.error && <p role="alert" className="border-b border-border bg-warm-ivory px-4 py-2 text-sm">{history.error}</p>}
            <MessageHistory key={`history:${conversation.id}`} conversation={conversation} messages={history.messages} accessPending={historyAccessMasked} nextCursor={history.nextCursor} direction={history.direction} readReady={history.readReady} loadingPage={history.loadingPage} pageError={history.pageError} onLoadPage={(firstUnread) => void history.loadPage(firstUnread)} onRefresh={history.refresh} onRead={read} hasNewer={history.hasNewer} onJumpToLatest={history.jumpToLatest} onFollowingLatestChanged={history.setFollowingLatest} ownSentMessageId={ownSentMessage?.conversationId === conversation.id ? ownSentMessage.messageId : null} receiptProofs={history.receiptEvidence.byMessage} receipts={conversation.conversationType === "direct" ? receipts.get(conversation.id) : undefined} />
            <TypingIndicator wording={typing.wording} />
            {conversation.canReply && replyCheckingId !== conversation.id ? <ReplyComposer key={`reply:${conversation.id}`} body={visibleDraft} pendingAccess={pendingDraftAccess} onChange={(body) => drafts.set(conversation.id, body, conversation.readAccessGeneration)} onTypingInput={typing.input} onStopTyping={typing.stop} onSend={send} sending={!!sendingId} error={sendError?.id === conversation.id && !sendConfirmed ? sendError.text : null} cooldown={cooldown.blocked} /> : <p role="status" className="shrink-0 border-t border-border bg-white px-5 py-4 text-sm text-muted-foreground">{replyCheckingId === conversation.id ? "Checking reply availability…" : "You can no longer reply to this conversation."}</p>}
          </> : null}
        </>}
      </section>
    </div>
    <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
  </div>;
}
