/* TutorSeekers notification worker. No fetch handler, application cache or private content. */
"use strict";

function isPushUuid(value) { return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function pushExact(value, fields) { return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === fields.length && Object.keys(value).every((key) => fields.includes(key)); }
function validPushPayload(value) { return pushExact(value, ["version", "type", "notificationId", "subscriptionGeneration", "plural"]) && value.version === 1 && value.type === "message" && isPushUuid(value.notificationId) && isPushUuid(value.subscriptionGeneration) && typeof value.plural === "boolean"; }
function validPushOwner(value) {
  return pushExact(value, ["version", "deviceId", "revision", "ownerToken", "generation", "lastGeneration", "renewal", "seen"]) && value.version === 1 && isPushUuid(value.deviceId) && isPushUuid(value.revision) &&
    (value.ownerToken === null || typeof value.ownerToken === "string" && /^[a-f0-9]{64}$/.test(value.ownerToken)) && (value.generation === null || isPushUuid(value.generation)) && (value.lastGeneration === null || isPushUuid(value.lastGeneration)) && typeof value.renewal === "boolean" && Array.isArray(value.seen) && value.seen.length <= 64 && value.seen.every(isPushUuid);
}
function publicPushOwner(value) { return { version: value.version, deviceId: value.deviceId, revision: value.revision, ownerToken: value.ownerToken, generation: value.generation, lastGeneration: value.lastGeneration, renewal: value.renewal }; }
function emptyPushOwner() { return { version: 1, deviceId: crypto.randomUUID(), revision: crypto.randomUUID(), ownerToken: null, generation: null, lastGeneration: null, renewal: false, seen: [] }; }

function createPushOwnershipStore(database) {
  let opening;
  const open = () => opening ??= new Promise((resolve, reject) => {
    const request = database.open("tutorseekers-push", 1);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains("ownership")) request.result.createObjectStore("ownership"); };
    request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); opening = undefined; }; resolve(request.result); };
    request.onerror = () => { opening = undefined; reject(new Error("Push ownership storage unavailable")); };
    request.onblocked = () => { opening = undefined; reject(new Error("Push ownership storage unavailable")); };
  });
  const update = async (change) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("ownership", "readwrite");
      const store = transaction.objectStore("ownership"); const read = store.get("current"); let result;
      read.onsuccess = () => {
        const previous = validPushOwner(read.result) ? read.result : emptyPushOwner();
        try { result = change(previous); if (!validPushOwner(result.owner)) throw new Error("Invalid push ownership"); if (result.owner !== read.result) store.put(result.owner, "current"); }
        catch { transaction.abort(); }
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = transaction.onabort = () => reject(new Error("Push ownership storage unavailable"));
    });
  };
  return { read: async () => (await update((owner) => ({ owner, applied: true }))).owner, update };
}

function createPushNotificationWorker({ store, registration, clients, origin }) {
  let queue = Promise.resolve(); let queued = 0;
  const serialize = (operation, essential = false) => {
    if (queued >= (essential ? 36 : 32)) return Promise.reject(new Error("Push work unavailable"));
    queued++; const task = queue.then(operation); queue = task.catch(() => undefined).finally(() => { queued--; }); return task;
  };
  const notifyClients = async () => { for (const client of await clients.matchAll({ type: "window", includeUncontrolled: true })) if (new URL(client.url).origin === origin) client.postMessage({ version: 1, type: "push-owner-changed" }); };
  const closeNotifications = async (generation) => {
    for (const notification of await registration.getNotifications()) if (notification.data?.version === 1 && notification.data?.type === "message" && notification.data?.subscriptionGeneration === generation) notification.close();
  };
  return {
    message(input) {
      return serialize(async () => {
        if (!input || input.version !== 1) throw new Error("Invalid push ownership request");
        if (pushExact(input, ["version", "operation"]) && input.operation === "read") return { applied: true, owner: publicPushOwner(await store.read()) };
        if (pushExact(input, ["version", "operation", "expectedRevision", "ownerToken", "generation"]) && input.operation === "install" && isPushUuid(input.expectedRevision) && typeof input.ownerToken === "string" && /^[a-f0-9]{64}$/.test(input.ownerToken) && isPushUuid(input.generation)) {
          const result = await store.update((owner) => owner.revision !== input.expectedRevision ? { owner, applied: owner.ownerToken === input.ownerToken && owner.generation === input.generation } : { owner: { ...owner, revision: crypto.randomUUID(), ownerToken: input.ownerToken, generation: input.generation, lastGeneration: input.generation, renewal: false, seen: owner.generation === input.generation ? owner.seen : [] }, applied: true });
          if (result.applied) await notifyClients();
          return { applied: result.applied, owner: publicPushOwner(result.owner) };
        }
        if (pushExact(input, ["version", "operation", "expectedRevision", "generations"]) && input.operation === "clear" && isPushUuid(input.expectedRevision) && Array.isArray(input.generations) && input.generations.length <= 2 && input.generations.every(isPushUuid)) {
          let closed = null;
          const result = await store.update((owner) => {
            if (owner.revision !== input.expectedRevision && (!owner.generation || !input.generations.includes(owner.generation))) return { owner, applied: false };
            closed = owner.generation;
            return { owner: { ...owner, revision: crypto.randomUUID(), ownerToken: null, generation: null, renewal: false, seen: [] }, applied: true };
          });
          if (closed) await closeNotifications(closed);
          if (result.applied) await notifyClients();
          return { applied: result.applied, owner: publicPushOwner(result.owner) };
        }
        if (pushExact(input, ["version", "operation", "expectedRevision", "generation"]) && input.operation === "tombstone" && isPushUuid(input.expectedRevision) && isPushUuid(input.generation)) {
          const result = await store.update((owner) => owner.revision !== input.expectedRevision || owner.generation !== null ? { owner, applied: false } : { owner: { ...owner, revision: crypto.randomUUID(), lastGeneration: input.generation, ownerToken: null, renewal: false, seen: [] }, applied: true });
          return { applied: result.applied, owner: publicPushOwner(result.owner) };
        }
        throw new Error("Invalid push ownership request");
      }, true);
    },
    push(payload) {
      if (!validPushPayload(payload)) return Promise.resolve();
      return serialize(async () => {
        const owner = await store.read();
        if (!owner.ownerToken || owner.generation !== payload.subscriptionGeneration || owner.seen.includes(payload.notificationId)) return;
        await registration.showNotification("TutorSeekers", { body: payload.plural ? "You have new messages." : "You have a new message.", icon: "/push-icon-192.png", tag: `tutorseekers-${owner.generation}`, renotify: false, data: { version: 1, type: "message", subscriptionGeneration: owner.generation } });
        await store.update((current) => current.revision !== owner.revision || current.generation !== owner.generation ? { owner: current, applied: false } : { owner: { ...current, seen: [...current.seen.filter((id) => id !== payload.notificationId), payload.notificationId].slice(-64) }, applied: true });
      });
    },
    subscriptionChanged() {
      return serialize(async () => {
        let closed = null;
        await store.update((owner) => { closed = owner.generation; return { owner: { ...owner, revision: crypto.randomUUID(), generation: null, renewal: !!owner.ownerToken, seen: [] }, applied: true }; });
        if (closed) await closeNotifications(closed);
        await notifyClients();
      }, true);
    },
    async click(notification) {
      notification.close();
      const destination = `${origin}/messages`;
      const windows = await clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        let url; try { url = new URL(client.url); } catch { continue; }
        if (url.origin !== origin) continue;
        try { const navigated = await client.navigate(destination); if (navigated) { await navigated.focus(); return; } } catch { /* Try another suitable local window or open the generic destination. */ }
      }
      await clients.openWindow(destination);
    },
  };
}

if (typeof self !== "undefined" && typeof self.addEventListener === "function" && self.registration) {
  const pushWorker = createPushNotificationWorker({ store: createPushOwnershipStore(self.indexedDB), registration: self.registration, clients: self.clients, origin: self.location.origin });
  self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener("message", (event) => {
    if (!event.source || !event.source.url || new URL(event.source.url).origin !== self.location.origin || event.ports.length !== 1) return;
    const port = event.ports[0];
    event.waitUntil(pushWorker.message(event.data).then((result) => port.postMessage({ version: 1, ok: true, ...result }), () => port.postMessage({ version: 1, ok: false })).finally(() => port.close()));
  });
  self.addEventListener("push", (event) => {
    let payload; try { payload = event.data?.json(); } catch { return; }
    event.waitUntil(pushWorker.push(payload).catch(() => undefined));
  });
  self.addEventListener("pushsubscriptionchange", (event) => event.waitUntil(pushWorker.subscriptionChanged().catch(() => undefined)));
  self.addEventListener("notificationclick", (event) => event.waitUntil(pushWorker.click(event.notification).catch(() => undefined)));
}
