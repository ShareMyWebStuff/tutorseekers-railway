import { fileKind } from "../../../shared/chat-attachments";
import type { RoomChatState } from "./controller";
import { roomRetryAfterMs } from "./retry-after";

type Phase = "Preparing" | "Uploading" | "Checking file" | "Ready" | "Upload failed" | "File rejected" | "Check again";
type Selection = {
  key: string;
  requestId: string;
  file: File;
  id?: string;
  name: string;
  status: Phase;
  progress: number;
  checks: number;
};
type Reservation = { id: string; name: string; status: string };
export type UploadTransport = {
  initiate(file: File, requestId: string, signal: AbortSignal): Promise<Reservation>;
  upload(id: string, file: File, signal: AbortSignal, progress: (percent: number) => void): Promise<void>;
  status(ids: string[], signal: AbortSignal): Promise<Reservation[]>;
  cancel(id: string, signal: AbortSignal): Promise<void>;
};
export class UploadLimit extends Error {
  constructor(readonly retryAfter: string | null) { super("Upload limit reached"); }
}

export function attachmentCapability({ access, room }: Pick<RoomChatState, "access" | "room">) {
  if (access !== "ready") return access;
  if (!room?.canSend) return "readonly";
  return room.attachmentLimits ?? "disabled";
}

type Capability = ReturnType<typeof attachmentCapability>;
type Timer = ReturnType<typeof setTimeout>;

// One owner per room, identity and session. Store snapshots never expose mutable
// attempts. A retry replaces the attempt, not the selection or its position.
export function createAttachmentQueue(api: UploadTransport) {
  const listeners = new Set<() => void>();
  const items = new Map<string, Selection>();
  const attempts = new Map<string, AbortController>();
  let lifetime = new AbortController();
  let capability: Capability = "checking";
  let sending = false;
  let notice = "";
  let retryAt = 0;
  let cooldown: Timer | undefined;
  let poll: Timer | undefined;
  let reading: AbortController | undefined;
  const snapshot = () => ({ items: Array.from(items.values(), item => ({ ...item })), notice, retryAt });
  let state = snapshot();

  function publish() {
    state = snapshot();
    for (const listener of listeners) listener();
    schedule();
  }

  function stopPolling() {
    clearTimeout(poll);
    poll = undefined;
    reading?.abort();
    reading = undefined;
  }

  function wake() {
    clearTimeout(cooldown);
    const remaining = retryAt - Date.now();
    if (remaining > 0) cooldown = setTimeout(wake, remaining);
    else {
      retryAt = 0;
      publish();
    }
  }

  function limit(error: unknown) {
    if (!(error instanceof UploadLimit)) return;
    const now = Date.now();
    retryAt = Math.max(retryAt, now + roomRetryAfterMs(error.retryAfter, now));
    clearTimeout(poll);
    poll = undefined;
    wake();
  }

  const pending = () => [...items.values()].filter(item => item.status === "Checking file");
  function schedule() {
    if (poll || reading || retryAt || typeof capability !== "object") return;
    const first = pending()[0];
    if (first) poll = setTimeout(check, Math.min(8000, 750 * 2 ** first.checks));
  }

  async function check() {
    poll = undefined;
    const group = pending();
    if (!group.length) return;
    const owner = new AbortController();
    reading = owner;
    const current = (item: Selection) => items.get(item.key) === item;
    try {
      const rows = await api.status(group.map(item => item.id!), owner.signal);
      if (owner.signal.aborted) return;
      for (const item of group.filter(current)) {
        const row = rows.find(row => row.id === item.id);
        if (!row || ["rejected", "expired", "withdrawn", "attached"].includes(row.status)) item.status = "File rejected";
        else if (row.status === "ready") {
          item.name = row.name;
          item.status = "Ready";
        } else if (++item.checks >= 9) item.status = "Check again";
      }
    } catch (error) {
      if (owner.signal.aborted) return;
      for (const item of group.filter(current)) item.status = "Check again";
      limit(error);
    } finally {
      if (reading === owner) {
        reading = undefined;
        publish();
      }
    }
  }

  async function prepare(item: Selection) {
    const owner = new AbortController();
    attempts.set(item.key, owner);
    const { signal } = owner;
    item.status = "Preparing";
    item.progress = item.checks = 0;
    publish();
    try {
      // Recover ambiguous POST and PUT outcomes before spending another reservation.
      let result = await api.initiate(item.file, item.requestId, signal);
      if (signal.aborted) return;
      if (result.status === "expired") {
        if (retryAt) throw Error();
        item.id = undefined;
        item.requestId = crypto.randomUUID();
        result = await api.initiate(item.file, item.requestId, signal);
        if (signal.aborted) return;
      }
      item.id = result.id;
      item.name = result.name;
      if (result.status === "reserved") {
        if (retryAt) throw Error();
        item.status = "Uploading";
        publish();
        await api.upload(result.id, item.file, signal, percent => {
          if (signal.aborted || item.status !== "Uploading") return;
          item.progress = percent;
          publish();
        });
        if (signal.aborted) return;
      } else if (!["uploading", "queued", "scanning", "ready"].includes(result.status)) {
        item.status = "File rejected";
        return;
      }
      item.status = "Checking file";
    } catch (error) {
      if (signal.aborted) return;
      item.status = "Upload failed";
      limit(error);
    } finally {
      if (attempts.get(item.key) === owner) {
        attempts.delete(item.key);
        publish();
      }
    }
  }

  function discard(key: string) {
    items.delete(key);
    attempts.get(key)?.abort();
    attempts.delete(key);
    if (!pending().length) stopPolling();
  }

  function dispose() {
    capability = "denied";
    for (const key of items.keys()) discard(key);
    lifetime.abort();
    clearTimeout(cooldown);
    retryAt = 0;
    notice = "";
    state = snapshot();
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => state,
    dispose,
    configure(next: Capability, busy: boolean, sent?: readonly string[]) {
      if (next === "denied") {
        dispose();
        for (const listener of listeners) listener();
        return;
      }
      if (lifetime.signal.aborted) lifetime = new AbortController();
      capability = next;
      sending = busy;
      for (const item of items.values()) if (item.id && sent?.includes(item.id)) discard(item.key);
      if (typeof next !== "object") stopPolling();
      // Transient verification pauses polling. A confirmed capability loss
      // retires in-flight work and requires explicit recovery on re-enable.
      if (next === "disabled" || next === "readonly") {
        for (const owner of attempts.values()) owner.abort();
        attempts.clear();
        for (const item of items.values()) {
          if (item.status === "Ready" || item.status === "Checking file") item.status = "Check again";
          if (item.status === "Preparing" || item.status === "Uploading") item.status = "Upload failed";
        }
        notice = "";
      }
      publish();
    },
    add(files: File[]) {
      if (typeof capability !== "object" || sending || retryAt) return;
      notice = "";
      for (const file of files) {
        const used = [...items.values()].reduce((n, item) => n + item.file.size, 0);
        if (items.size >= capability.maxFiles || file.size + used > capability.total ||
            !file.size || file.size > capability.maxBytes || !fileKind(file.name, file.type)) {
          notice = "Check the file type, number and size of your attachments.";
          continue;
        }
        const key = crypto.randomUUID();
        const item: Selection = { key, requestId: key, file, name: file.name, status: "Preparing", progress: 0, checks: 0 };
        items.set(key, item);
        void prepare(item);
      }
      publish();
    },
    retry(key: string) {
      if (typeof capability !== "object" || sending || retryAt || attempts.has(key)) return;
      const item = items.get(key);
      if (item?.status === "Upload failed") void prepare(item);
      else if (item?.status === "Check again") {
        item.checks = 0;
        item.status = "Checking file";
        publish();
      }
    },
    remove(key: string) {
      const item = items.get(key);
      if (!item || sending) return;
      discard(key);
      if (item.id) void api.cancel(item.id, lifetime.signal).catch(() => undefined);
      publish();
    },
  };
}
