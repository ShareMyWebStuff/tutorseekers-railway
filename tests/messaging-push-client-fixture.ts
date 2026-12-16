import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { BrowserPushStatus, BrowserPushSubscription } from "../shared/browser-push.js";
import { createPushController } from "../src/lib/push/client/controller.js";
import type { PushBrowser, PushOwner } from "../src/lib/push/client/browser.js";
import type { PushClient } from "../src/lib/push/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";

export const pushPublicKey = "B".repeat(87);
export const ownerToken = "a".repeat(64);
export const nativeSubscription: BrowserPushSubscription = { endpoint: "https://fcm.googleapis.com/fcm/send/fictional-device", expirationTime: null, keys: { p256dh: "B".repeat(87), auth: "c".repeat(22) } };
export function pushStatus(overrides: Partial<BrowserPushStatus> = {}): BrowserPushStatus { return { configured: true, eligible: true, browserNotificationsEnabled: false, version: "0", deviceCount: 0, currentDevice: null, registrationGeneration: null, vapidPublicKey: pushPublicKey, ownerToken, ...overrides }; }
export async function flushPush() { for (let index = 0; index < 80; index++) await Promise.resolve(); }
export function deferredPush<Value>() { let resolve!: (value: Value) => void; let reject!: (error: unknown) => void; const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

export function pushFixture(t: TestContext, overrides: Partial<BrowserPushStatus> = {}) {
  const local = { permission: "default" as NotificationPermission, supported: true, installationRequired: false, owner: { version: 1, deviceId: randomUUID(), revision: randomUUID(), ownerToken: null, generation: null, lastGeneration: null, renewal: false } as PushOwner, subscription: null as BrowserPushSubscription | null, applicationServerKey: null as string | null, now: 0 };
  const server = { status: pushStatus(overrides), generation: null as string | null, registered: false, otherDevices: 0, registrationId: randomUUID() };
  const calls = { permission: 0, prepare: 0, nativeSubscribe: 0, nativeUnsubscribe: 0, install: 0, clear: 0, tombstone: 0, status: 0, preference: 0, register: 0, remove: 0, disableAll: 0, authenticationLost: 0 };
  const result = (include = true): BrowserPushStatus => ({ ...server.status, deviceCount: server.otherDevices + Number(server.registered), currentDevice: include && server.registered ? { registrationId: server.registrationId, generation: server.generation! } : null, registrationGeneration: include ? server.generation : null });
  const browser: PushBrowser = {
    capability: () => ({ supported: local.supported, permission: local.supported ? local.permission : "unsupported", installationRequired: local.installationRequired }),
    requestPermission: async () => { calls.permission++; local.permission = "granted"; return "granted"; },
    inspect: async () => ({ owner: { ...local.owner }, subscription: local.subscription, applicationServerKey: local.applicationServerKey }),
    prepare: async () => { calls.prepare++; return { ...local.owner }; },
    install: async (owner, token, generation) => {
      calls.install++;
      const applied = owner.revision === local.owner.revision || local.owner.ownerToken === token && local.owner.generation === generation;
      if (applied) local.owner = { ...local.owner, revision: randomUUID(), ownerToken: token, generation, lastGeneration: generation, renewal: false };
      return { applied, owner: { ...local.owner } };
    },
    clear: async (owner, generations = owner.generation ? [owner.generation] : []) => {
      calls.clear++;
      const applied = owner.revision === local.owner.revision || !!local.owner.generation && generations.includes(local.owner.generation);
      if (applied) local.owner = { ...local.owner, revision: randomUUID(), ownerToken: null, generation: null, renewal: false };
      return { applied, owner: { ...local.owner } };
    },
    tombstone: async (owner, generation) => { calls.tombstone++; const applied = owner.revision === local.owner.revision && local.owner.generation === null; if (applied) local.owner = { ...local.owner, revision: randomUUID(), lastGeneration: generation, ownerToken: null, renewal: false }; return { applied, owner: { ...local.owner } }; },
    subscribe: async (key) => { calls.nativeSubscribe++; local.subscription = { ...nativeSubscription }; local.applicationServerKey = key; return local.subscription; },
    unsubscribe: async (subscription) => { if (subscription && local.subscription?.endpoint === subscription.endpoint && local.subscription.keys.auth === subscription.keys.auth) { calls.nativeUnsubscribe++; local.subscription = null; local.applicationServerKey = null; } },
  };
  const api: PushClient = {
    status: async (hint) => { calls.status++; return result(!!hint && hint.deviceId === local.owner.deviceId); },
    preference: async (input) => {
      calls.preference++; if (input.version !== server.status.version) throw new MessagingClientError(409);
      if (input.browserNotificationsEnabled && !server.status.eligible) throw new MessagingClientError(403);
      server.status = { ...server.status, browserNotificationsEnabled: input.browserNotificationsEnabled, version: String(BigInt(server.status.version) + BigInt(1)) };
      if (!input.browserNotificationsEnabled) { if (server.generation) server.generation = randomUUID(); server.registered = false; server.otherDevices = 0; }
      return result();
    },
    register: async (input) => {
      calls.register++; if (!server.status.browserNotificationsEnabled || !server.status.eligible) throw new MessagingClientError(403);
      if (input.version !== server.status.version || server.generation && input.expectedGeneration !== server.generation) throw new MessagingClientError(409);
      server.generation = server.registered ? server.generation : randomUUID(); server.registered = true; return result();
    },
    remove: async (input) => { calls.remove++; if (input.generation !== server.generation) return { revoked: true, generation: null }; server.generation = randomUUID(); server.registered = false; return { revoked: true, generation: server.generation }; },
    disableAll: async (version) => { calls.disableAll++; return api.preference({ version, browserNotificationsEnabled: false }); },
  };
  const controller = createPushController({ api, browser, now: () => local.now, onAuthenticationLost: () => { calls.authenticationLost++; } });
  t.after(() => controller.dispose());
  return { controller, local, server, calls, api, browser, async ready() { controller.start(); await flushPush(); }, async registered() { await this.ready(); if (!server.status.browserNotificationsEnabled) await controller.setAccountEnabled(true); await controller.enableDevice(); await flushPush(); } };
}
