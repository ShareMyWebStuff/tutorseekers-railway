import { channel } from "node:diagnostics_channel";
const stages = [
  "arrival",
  "dispatch",
  "coalesced",
  "queue",
  "acquire",
  "metadata",
  "posting",
  "visibility",
  "transaction",
  "emit",
] as const;
export type Timing = Partial<Record<(typeof stages)[number], [number, number, number]>>;
export function validTiming(input: unknown): input is Timing {
  return (
    !!input &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.entries(input).every(
      ([key, value]) =>
        stages.some((stage) => stage === key) &&
        Array.isArray(value) &&
        value.length === 3 &&
        value.every((n) => Number.isFinite(n) && n >= 0),
    )
  );
}
export function sampleRoomStages() {
  let data: Timing = {};
  const stream = channel("tutorseekers.room-timing");
  function collect(event: unknown) {
    const [stage, ms] = event as [(typeof stages)[number], number];
    const row = (data[stage] ??= [0, 0, 0]);
    row[0]++;
    row[1] += ms;
    row[2] = Math.max(row[2], ms);
  }
  stream.subscribe(collect);
  return {
    read() {
      const current = data;
      data = {};
      return current;
    },
    close() {
      stream.unsubscribe(collect);
    },
  };
}
