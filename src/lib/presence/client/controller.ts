import { isAccountPrivacy, type AccountPrivacy } from "../../../../shared/account-privacy";
import { isPresencePreference } from "../../../../shared/realtime/presence-events";
import { presenceTiming } from "../../../../shared/realtime/presence-events";
import type { PresencePublication } from "../../realtime/client";
import { createPresenceActivity } from "./activity";
import { createPresenceSubscriptions } from "./subscriptions";
import { createPrivacyClient } from "./privacy-api";
import { presenceClock, type PresenceClock } from "./presence-state";

export function createPresenceClientController(identity: { userId: string; sessionId: string } | null, publish: (value: PresencePublication) => boolean, options: { clock?: PresenceClock; uuid?(): string } = {}) {
  const clock = options.clock ?? presenceClock;
  const subscriptions = createPresenceSubscriptions((payload) => publish({ event: "presence:subscribe", payload }), { ...options, clock });
  const activity = createPresenceActivity({ activity: () => publish({ event: "presence:activity", payload: { version: 1 } }), visibility: (visible) => publish({ event: "presence:visibility", payload: { version: 1, visible } }) }, clock.now);
  const listeners = new Set<() => void>();
  const api = identity ? createPrivacyClient(identity) : null;
  let connected = false;
  let visible = false;
  let active = false;
  let suspended = false;
  let socketConfirmed = false;
  let pause = false;
  let pauseVersion: string | null = null;
  let preference: AccountPrivacy | null = null;
  let verified = false;
  let authorityTimer: number | ReturnType<typeof setTimeout> | undefined;
  let preferenceSnapshot: Readonly<{ value: AccountPrivacy | null; verified: boolean }> = { value: null, verified: false };
  let preferenceRevision = 0;
  let watching: object | null = null;
  const notify = () => { const valid = verified && active && !suspended; if (preferenceSnapshot.value !== preference || preferenceSnapshot.verified !== valid) preferenceSnapshot = { value: preference, verified: valid }; for (const listener of listeners) listener(); };
  const configure = () => activity.configure({ enabled: active && !suspended && verified && connected && socketConfirmed && !pause && preference?.eligible === true && preference.shareOnlinePresence, visible });
  const clearAuthorityTimer = () => { if (authorityTimer !== undefined) clock.clearTimeout(authorityTimer); authorityTimer = undefined; };
  const renewAuthority = () => { clearAuthorityTimer(); verified = true; authorityTimer = clock.setTimeout(() => { authorityTimer = undefined; verified = false; configure(); notify(); }, presenceTiming.freshnessMs); };
  const applyPreference = (value: AccountPrivacy, expectedRevision?: number) => {
    if (!active || suspended || !isAccountPrivacy(value) || expectedRevision !== undefined && expectedRevision !== preferenceRevision || preference && BigInt(value.version) < BigInt(preference.version)) return false;
    if (!preference || preference.eligible !== value.eligible || preference.shareOnlinePresence !== value.shareOnlinePresence || preference.version !== value.version) { preference = value; preferenceRevision++; notify(); }
    renewAuthority(); configure(); notify(); return true;
  };
  return {
    api,
    subscribe(listener: () => void) { listeners.add(listener); const stop = subscriptions.state.subscribe(listener); return () => { listeners.delete(listener); stop(); }; },
    getPreference: () => preference,
    getPreferenceSnapshot: () => preferenceSnapshot,
    getPreferenceRevision: () => preferenceRevision,
    matchesUser: (userId: string) => identity?.userId === userId && active && !suspended,
    isSharing: () => active && !suspended && verified && connected && visible && socketConfirmed && !pause && preference?.eligible === true && preference.shareOnlinePresence,
    start() { active = true; configure(); notify(); },
    connect(value: boolean) { if (connected === value) return; connected = value; socketConfirmed = false; subscriptions.setConnected(value && active && !suspended); configure(); notify(); },
    visibility(value: boolean) { const changed = visible !== value; visible = value; configure(); if (changed) notify(); },
    input: activity.input,
    status: subscriptions.state.status,
    watch(owner: object, ids: readonly string[]) { if (suspended) return; watching = owner; subscriptions.watch(ids); },
    unwatch(owner: object) { if (watching !== owner) return; watching = null; subscriptions.watch([]); },
    receive: subscriptions.receive,
    ownPreference(value: unknown) {
      if (!active || suspended || !connected || !isPresencePreference(value)) return;
      if (preference && BigInt(value.preferenceVersion) < BigInt(preference.version)) return;
      if (pause && pauseVersion !== null && BigInt(value.preferenceVersion) > BigInt(pauseVersion)) { pause = false; pauseVersion = null; }
      socketConfirmed = true;
      applyPreference({ eligible: value.eligible, shareOnlinePresence: value.shareOnlinePresence, version: value.preferenceVersion });
      configure(); notify();
    },
    applyPreference,
    confirmHttpPreference(value: AccountPrivacy, expectedRevision?: number) { const applied = applyPreference(value, expectedRevision); if (applied) { socketConfirmed = connected; configure(); notify(); } return applied; },
    clearPreference() { clearAuthorityTimer(); verified = false; preference = null; preferenceRevision++; socketConfirmed = false; activity.dispose(); subscriptions.revoke(); configure(); notify(); },
    pauseSharing(value: boolean) { pause = value; pauseVersion = value ? preference?.version ?? null : null; if (value) activity.dispose(); configure(); notify(); },
    invalidate(conversationId?: string) { subscriptions.revoke(conversationId); subscriptions.refresh(conversationId); },
    suspend() { suspended = true; clearAuthorityTimer(); verified = false; activity.dispose(); subscriptions.setConnected(false); preference = null; preferenceRevision++; watching = null; notify(); },
    dispose() { active = false; connected = false; socketConfirmed = false; suspended = false; pause = false; pauseVersion = null; clearAuthorityTimer(); verified = false; activity.dispose(); subscriptions.dispose(); preference = null; preferenceRevision++; watching = null; preferenceSnapshot = { value: null, verified: false }; listeners.clear(); },
  };
}
export type PresenceClientController = ReturnType<typeof createPresenceClientController>;
