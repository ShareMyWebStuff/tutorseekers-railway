import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { BrowserContext } from "playwright-core";
import type { BrowserPushSubscription } from "../../shared/browser-push.js";

type SubscriptionFixture = Readonly<{
  endpoint: string;
  expirationTime: null;
  keys: { p256dh: string; auth: string };
  applicationServerKey: readonly number[];
}>;
export type PushBrowserAdapter = Readonly<{
  diagnostics(): Readonly<{ permissionRequests: number; requestsWithUserActivation: number; subscribeCalls: number; getSubscriptionCalls: number; unsubscribeCalls: number; activeSubscription: boolean; userVisibleOnly: boolean; applicationServerKeyMatches: boolean }>;
  endpoint(): string | null;
}>;
const installed = new WeakMap<BrowserContext, PushBrowserAdapter>();

/**
 * Test-only browser PushManager provisioning. Native permission values,
 * requestPermission(), service-worker registration and notifications remain
 * real. This adapter never enrols with or contacts a vendor push service.
 */
export async function installPushBrowserAdapter(context: BrowserContext, origin: string, vapidPublicKey: string, createReceiver: () => BrowserPushSubscription): Promise<PushBrowserAdapter> {
  const existing = installed.get(context); if (existing) return existing;
  assert.equal(new URL(origin).origin, origin);
  assert(["localhost", "127.0.0.1"].includes(new URL(origin).hostname));
  const expectedKey = [...Buffer.from(vapidPublicKey, "base64url")];
  assert.equal(expectedKey.length, 65); assert.equal(expectedKey[0], 4);
  const name = `tsrt012PushAdapter_${randomUUID().replaceAll("-", "")}`;
  let subscription: SubscriptionFixture | null = null;
  const statistics = { permissionRequests: 0, requestsWithUserActivation: 0, subscribeCalls: 0, getSubscriptionCalls: 0, unsubscribeCalls: 0, userVisibleOnly: true, applicationServerKeyMatches: true };
  await context.exposeBinding(name, (source, input: unknown) => {
    assert.equal(new URL(source.frame.url()).origin, origin, "The push fixture was invoked by an unrelated origin.");
    assert(input && typeof input === "object" && "method" in input);
    if (input.method === "permission") { statistics.permissionRequests++; if ("active" in input && input.active === true) statistics.requestsWithUserActivation++; return null; }
    if (input.method === "get") { statistics.getSubscriptionCalls++; return subscription; }
    if (input.method === "unsubscribe") {
      statistics.unsubscribeCalls++;
      const matches = !!subscription && "endpoint" in input && input.endpoint === subscription.endpoint && "auth" in input && input.auth === subscription.keys.auth && "p256dh" in input && input.p256dh === subscription.keys.p256dh;
      if (matches) subscription = null; return matches;
    }
    assert.equal(input.method, "subscribe"); statistics.subscribeCalls++;
    assert("userVisibleOnly" in input && "applicationServerKey" in input && Array.isArray(input.applicationServerKey));
    statistics.userVisibleOnly &&= input.userVisibleOnly === true;
    statistics.applicationServerKeyMatches &&= JSON.stringify(input.applicationServerKey) === JSON.stringify(expectedKey);
    assert(statistics.userVisibleOnly && statistics.applicationServerKeyMatches, "The application did not request a correctly configured user-visible native subscription.");
    if (!subscription) {
      const receiver = createReceiver(); assert.equal(receiver.expirationTime, null);
      subscription = { endpoint: receiver.endpoint, expirationTime: null, keys: { ...receiver.keys }, applicationServerKey: expectedKey };
    }
    return subscription;
  });
  // Plain JavaScript avoids transpiler-generated named-function helpers in
  // code serialized into the separate browser realm.
  await context.addInitScript({ content: `(() => {
    if (typeof PushManager === 'undefined' || typeof Notification === 'undefined') return;
    const call = window[${JSON.stringify(name)}];
    const nativeRequest = Notification.requestPermission;
    Object.defineProperty(Notification, 'requestPermission', { configurable: true, value: function(...args) {
      void call({method:'permission',active:navigator.userActivation.isActive}).catch(() => {});
      return Reflect.apply(nativeRequest, Notification, args);
    }});
    const decode = value => Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0)).buffer;
    const wrap = value => value === null ? null : Object.defineProperties(Object.create(PushSubscription.prototype), {
      endpoint:{value:value.endpoint}, expirationTime:{value:value.expirationTime},
      options:{value:Object.freeze({userVisibleOnly:true,applicationServerKey:new Uint8Array(value.applicationServerKey).buffer})},
      getKey:{value:function(key){return key === 'p256dh' || key === 'auth' ? decode(value.keys[key]) : null;}},
      toJSON:{value:function(){return {endpoint:value.endpoint,expirationTime:value.expirationTime,keys:{...value.keys}};}},
      unsubscribe:{value:async function(){return await call({method:'unsubscribe',endpoint:value.endpoint,auth:value.keys.auth,p256dh:value.keys.p256dh});}}
    });
    Object.defineProperty(PushManager.prototype,'getSubscription',{configurable:true,value:async function(){return wrap(await call({method:'get'}));}});
    Object.defineProperty(PushManager.prototype,'subscribe',{configurable:true,value:async function(options){
      if(Notification.permission !== 'granted') throw new DOMException('Native notification permission is required.','NotAllowedError');
      const key=typeof options.applicationServerKey === 'string' ? new Uint8Array(decode(options.applicationServerKey)) : new Uint8Array(options.applicationServerKey);
      return wrap(await call({method:'subscribe',userVisibleOnly:options.userVisibleOnly,applicationServerKey:Array.from(key)}));
    }});
  })();` });
  const adapter: PushBrowserAdapter = { diagnostics: () => ({ ...statistics, activeSubscription: subscription !== null }), endpoint: () => subscription?.endpoint ?? null };
  installed.set(context, adapter); return adapter;
}
