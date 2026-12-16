export const slowConsumerLimits = Object.freeze({ packets: 256, bytes: 1_048_576 });
type Limits = Readonly<{ packets: number; bytes: number }>;
export type WriteAdmission = Readonly<{ allowed: boolean; reason: "ready" | "packets" | "bytes" | "unavailable" }>;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";
const bytes = (value: unknown): number => {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return Buffer.byteLength(value);
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
  throw new Error("Unsupported internal transport packet.");
};

export function privatePacketBytes(event: string, args: readonly unknown[]): number {
  // Current private contracts are bounded JSON metadata, without attachments.
  // The conservative framing allowance exceeds the default namespace prefix.
  try { return Buffer.byteLength(JSON.stringify([event, ...args])) + 64; }
  catch { return Infinity; }
}

// engine.io exposes these buffers at runtime but declares them private in its
// installed types. Keep compatibility checks here; never inspect/log contents.
export function admitSocketWrite(connection: unknown, prospectiveBytes: number, limits: Limits = slowConsumerLimits): WriteAdmission {
  if (!Number.isSafeInteger(limits.packets) || limits.packets < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1) throw new Error("Invalid slow consumer limits.");
  try {
    if (!object(connection) || !Array.isArray(connection.writeBuffer) || !object(connection.transport)) return { allowed: false, reason: "unavailable" };
    const queued = connection.writeBuffer;
    if (queued.length + 1 > limits.packets) return { allowed: false, reason: "packets" };
    if (!Number.isFinite(prospectiveBytes) || prospectiveBytes < 0 || prospectiveBytes > limits.bytes) return { allowed: false, reason: "bytes" };
    let buffered = prospectiveBytes;
    for (const packet of queued) {
      if (!object(packet)) return { allowed: false, reason: "unavailable" };
      buffered += bytes(packet.data) + 8;
      if (buffered > limits.bytes) return { allowed: false, reason: "bytes" };
    }
    const transport = connection.transport;
    let transportBytes: unknown;
    if (transport.name === "websocket") {
      if (!object(transport.socket)) return { allowed: false, reason: "unavailable" };
      transportBytes = transport.socket.bufferedAmount;
    } else if (transport.name === "polling") transportBytes = object(transport.res) ? transport.res.writableLength : 0;
    else return { allowed: false, reason: "unavailable" };
    if (typeof transportBytes !== "number" || !Number.isFinite(transportBytes) || transportBytes < 0) return { allowed: false, reason: "unavailable" };
    return buffered + transportBytes > limits.bytes ? { allowed: false, reason: "bytes" } : { allowed: true, reason: "ready" };
  } catch { return { allowed: false, reason: "unavailable" }; }
}

export function discardSocketTransport(connection: unknown): void {
  if (!object(connection)) return;
  // Engine.IO's public close(true) bypasses waiting for a blocked buffer drain.
  try { if (typeof connection.close === "function") connection.close(true); } catch { /* Continue independent transport teardown. */ }
  try {
    const transport = connection.transport;
    if (object(transport) && transport.name === "websocket" && object(transport.socket) && typeof transport.socket.terminate === "function") transport.socket.terminate();
    else if (object(transport) && transport.name === "polling" && object(transport.res) && typeof transport.res.destroy === "function") transport.res.destroy();
  } catch { /* Existing enclosing shutdown remains the final resource bound. */ }
}
