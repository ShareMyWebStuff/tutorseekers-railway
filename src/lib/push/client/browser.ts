import { isBrowserPushSubscription, isPushUuid, type BrowserPushSubscription } from "../../../../shared/browser-push";

export type PushOwner = Readonly<{ version: 1; deviceId: string; revision: string; ownerToken: string | null; generation: string | null; lastGeneration: string | null; renewal: boolean }>;
export type PushCapability = Readonly<{ supported: boolean; permission: NotificationPermission | "unsupported"; installationRequired: boolean }>;
export type PushInspection = Readonly<{ owner: PushOwner | null; subscription: BrowserPushSubscription | null; applicationServerKey: string | null }>;
export type PushBrowser = Readonly<{
  capability(): PushCapability;
  requestPermission(): Promise<NotificationPermission>;
  inspect(): Promise<PushInspection>;
  prepare(): Promise<PushOwner>;
  install(owner: PushOwner, ownerToken: string, generation: string): Promise<{ applied: boolean; owner: PushOwner }>;
  clear(owner: PushOwner, generations?: readonly string[]): Promise<{ applied: boolean; owner: PushOwner }>;
  tombstone(owner: PushOwner, generation: string): Promise<{ applied: boolean; owner: PushOwner }>;
  subscribe(publicKey: string): Promise<BrowserPushSubscription>;
  unsubscribe(subscription: BrowserPushSubscription | null): Promise<void>;
}>;

function isOwner(value: unknown): value is PushOwner {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).sort().join(",") === "deviceId,generation,lastGeneration,ownerToken,renewal,revision,version" && item.version === 1 && isPushUuid(item.deviceId) && isPushUuid(item.revision) &&
    (item.ownerToken === null || typeof item.ownerToken === "string" && /^[a-f0-9]{64}$/.test(item.ownerToken)) && (item.generation === null || isPushUuid(item.generation)) && (item.lastGeneration === null || isPushUuid(item.lastGeneration)) && typeof item.renewal === "boolean";
}
function bounded<Value>(operation: Promise<Value>, delay = 8_000): Promise<Value> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([operation, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Browser notifications unavailable")), delay); })]).finally(() => clearTimeout(timer));
}
export function createPushBrowser(): PushBrowser {
  let registration: ServiceWorkerRegistration | undefined;
  const capability = (): PushCapability => {
    if (typeof window === "undefined") return { supported: false, permission: "unsupported", installationRequired: false };
    const installed = window.matchMedia?.("(display-mode: standalone)").matches || "standalone" in navigator && navigator.standalone === true;
    const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) || navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
    const installationRequired = !!appleMobile && !installed;
    const supported = window.isSecureContext && "Notification" in window && "serviceWorker" in navigator && "PushManager" in window && !installationRequired;
    return { supported, permission: supported ? Notification.permission : "unsupported", installationRequired };
  };
  const existing = async () => {
    if (!("serviceWorker" in navigator)) return undefined;
    const found = registration ?? await bounded(navigator.serviceWorker.getRegistration("/"));
    if (found && (found.active || found.installing || found.waiting)) {
      const worker = found.active ?? found.installing ?? found.waiting;
      if (worker && new URL(worker.scriptURL).origin === location.origin && new URL(worker.scriptURL).pathname === "/sw.js" && new URL(found.scope).pathname === "/") registration = found;
    }
    return registration;
  };
  const ready = async (value: ServiceWorkerRegistration) => {
    if (value.active) return value.active;
    const worker = value.installing ?? value.waiting;
    if (!worker) throw new Error("Browser notifications unavailable");
    let cleanup = () => undefined as void;
    try {
      await bounded(new Promise<void>((resolve, reject) => {
        const changed = () => { if (worker.state === "activated") resolve(); else if (worker.state === "redundant") reject(new Error("Browser notifications unavailable")); };
        cleanup = () => worker.removeEventListener("statechange", changed);
        worker.addEventListener("statechange", changed); changed();
      }));
    } finally { cleanup(); }
    return value.active ?? worker;
  };
  const message = async (input: object) => {
    const value = await existing(); if (!value) throw new Error("Browser notifications unavailable");
    const worker = await ready(value); const channel = new MessageChannel();
    try {
      return await bounded(new Promise<{ applied: boolean; owner: PushOwner }>((resolve, reject) => {
        channel.port1.onmessage = (event: MessageEvent<unknown>) => {
          const result = event.data;
          if (!result || typeof result !== "object" || !("version" in result) || result.version !== 1 || !("ok" in result) || result.ok !== true || !("applied" in result) || typeof result.applied !== "boolean" || !("owner" in result) || !isOwner(result.owner)) reject(new Error("Browser notifications unavailable"));
          else resolve({ applied: result.applied, owner: result.owner });
        };
        worker.postMessage(input, [channel.port2]);
      }), 3_000);
    } finally { channel.port1.close(); channel.port2.close(); }
  };
  const read = () => message({ version: 1, operation: "read" });
  const encodeKey = (key: ArrayBuffer | null | undefined) => key ? btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : null;
  const serialize = (value: PushSubscription) => { const json = value.toJSON(); const result = { endpoint: json.endpoint, expirationTime: json.expirationTime ?? null, keys: json.keys }; if (!isBrowserPushSubscription(result)) throw new Error("Browser subscription unavailable"); return result; };
  return {
    capability,
    requestPermission: () => Notification.requestPermission(),
    async inspect() {
      const value = await existing(); if (!value) return { owner: null, subscription: null, applicationServerKey: null };
      const owner = (await read()).owner;
      const subscription = await bounded(value.pushManager.getSubscription());
      return { owner, subscription: subscription ? serialize(subscription) : null, applicationServerKey: subscription ? encodeKey(subscription.options.applicationServerKey) : null };
    },
    async prepare() {
      if (!capability().supported) throw new Error("Browser notifications unavailable");
      registration = await bounded(navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }));
      await ready(registration); return (await read()).owner;
    },
    install: (owner, ownerToken, generation) => message({ version: 1, operation: "install", expectedRevision: owner.revision, ownerToken, generation }),
    clear: (owner, generations = owner.generation ? [owner.generation] : []) => message({ version: 1, operation: "clear", expectedRevision: owner.revision, generations: [...new Set(generations)].slice(0, 2) }),
    tombstone: (owner, generation) => message({ version: 1, operation: "tombstone", expectedRevision: owner.revision, generation }),
    async subscribe(publicKey) {
      const value = await existing(); if (!value || !capability().supported) throw new Error("Browser notifications unavailable");
      const subscription = await bounded(value.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey }), 12_000);
      return serialize(subscription);
    },
    async unsubscribe(expected) {
      if (!expected) return;
      const value = await existing(); const current = value && await bounded(value.pushManager.getSubscription());
      if (current) { const json = serialize(current); if (json.endpoint === expected.endpoint && json.keys.auth === expected.keys.auth && json.keys.p256dh === expected.keys.p256dh) await bounded(current.unsubscribe()); }
    },
  };
}
