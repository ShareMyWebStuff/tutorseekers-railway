import { channel } from "node:diagnostics_channel";

// No IDs, payloads or wall-clock timestamps cross the profiling boundary.
const timings = channel("tutorseekers.room-timing");
export const roomTick = () => timings.hasSubscribers ? performance.now() : 0;
export function roomTiming(stage: string, start = 0) {
  if (timings.hasSubscribers) timings.publish([stage, start ? performance.now() - start : 0]);
}
