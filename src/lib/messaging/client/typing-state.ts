import { isConversationTypingChanged, typingTiming } from "../../../../shared/realtime/typing-events";

type Timer = number | ReturnType<typeof setTimeout>;
export type TypingClock = { now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };
const browserClock: TypingClock = { now: () => performance.now(), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };

/** Receives only a boolean from the real input handler; never retains draft text. */
export function createTypingActivity(publish: (isTyping: boolean) => boolean, clock: TypingClock = browserClock) {
  let enabled = false;
  let active = false;
  let lastPublished = 0;
  let timer: Timer | undefined;
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const stop = () => {
    clearTimer();
    if (active) { active = false; publish(false); }
  };
  return {
    setEnabled(value: boolean) { if (!value) stop(); enabled = value; },
    input(hasText: boolean) {
      if (!enabled) return;
      if (!hasText) { stop(); return; }
      const now = clock.now();
      if (!active || now - lastPublished >= typingTiming.refreshMs) {
        active = publish(true);
        if (active) lastPublished = now;
      }
      clearTimer();
      if (active) timer = clock.setTimeout(stop, typingTiming.inactivityMs);
    },
    stop,
    dispose() { enabled = false; stop(); },
  };
}

export type TypingParticipant = { userId: string | null; name: string; isCurrentUser: boolean };
export function typingWording(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is typing`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing`;
  return `${names[0]} and ${names.length - 1} others are typing`;
}

/** One selected conversation, at most its known participants and one expiry timer. */
export function createTypingParticipants(conversationId: string, clock: TypingClock = browserClock) {
  const listeners = new Set<() => void>();
  let known = new Map<string, string>();
  const sequences = new Map<string, bigint>();
  const expires = new Map<string, number>();
  let enabled = false;
  let timer: Timer | undefined;
  let snapshot = "";
  const notify = () => {
    const next = typingWording([...known].filter(([id]) => expires.has(id)).map(([, name]) => name));
    if (snapshot === next) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const schedule = () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    if (expires.size === 0) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      const now = clock.now();
      for (const [id, deadline] of expires) if (deadline <= now) expires.delete(id);
      notify(); schedule();
    }, Math.max(1, Math.min(...expires.values()) - clock.now()));
  };
  const clear = (resetOrder = false) => { expires.clear(); if (resetOrder) sequences.clear(); schedule(); notify(); };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    configure(participants: readonly TypingParticipant[], value: boolean) {
      known = new Map(participants.filter((participant) => !participant.isCurrentUser && participant.userId && participant.name.trim()).slice(0, 100).map((participant) => [participant.userId!, participant.name]));
      for (const id of sequences.keys()) if (!known.has(id)) sequences.delete(id);
      for (const id of expires.keys()) if (!known.has(id)) expires.delete(id);
      enabled = value;
      if (!enabled) clear(); else { notify(); schedule(); }
    },
    receive(payload: unknown) {
      if (!enabled || !isConversationTypingChanged(payload) || payload.conversationId !== conversationId || !known.has(payload.participantId)) return;
      const sequence = BigInt(payload.sequence);
      if (sequence <= (sequences.get(payload.participantId) ?? BigInt(0))) return;
      sequences.set(payload.participantId, sequence);
      if (payload.isTyping) expires.set(payload.participantId, clock.now() + typingTiming.clientExpiryMs);
      else expires.delete(payload.participantId);
      notify(); schedule();
    },
    clear,
    dispose() { enabled = false; clear(true); known.clear(); listeners.clear(); },
  };
}

export function createConversationTypingState(conversationId: string, publish: (isTyping: boolean) => boolean, clock: TypingClock = browserClock) {
  const activity = createTypingActivity(publish, clock);
  const incoming = createTypingParticipants(conversationId, clock);
  let participants: readonly TypingParticipant[] = [];
  let permitted = false;
  let connected = false;
  let visible = false;
  let suspended = false;
  let accessBlocked = false;
  let observedPending = false;
  const apply = () => {
    const enabled = !suspended && !accessBlocked && permitted && connected && visible;
    activity.setEnabled(enabled); incoming.configure(participants, enabled);
    if (!connected) incoming.clear(true);
  };
  return {
    subscribe: incoming.subscribe,
    getSnapshot: incoming.getSnapshot,
    configure(value: { participants: readonly TypingParticipant[]; permitted: boolean; connected: boolean; visible: boolean }) {
      ({ participants, permitted, connected, visible } = value);
      if (accessBlocked && !permitted) observedPending = true;
      if (accessBlocked && observedPending && permitted) accessBlocked = false;
      apply();
    },
    visibility(value: boolean) { visible = value; apply(); },
    suspend() { suspended = true; apply(); },
    invalidatePermission() { accessBlocked = true; observedPending = !permitted; apply(); },
    receive: incoming.receive,
    input: activity.input,
    stop: activity.stop,
    dispose() { activity.dispose(); incoming.dispose(); },
  };
}
