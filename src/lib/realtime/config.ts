export type RealtimeClientConfig = Readonly<{ url: string | null; errorCode: "CONFIGURATION_INVALID" | null }>;

export function loadRealtimeClientConfig(value: string | undefined, nodeEnv = "development"): RealtimeClientConfig {
  const configured = value ?? (nodeEnv === "production" ? undefined : "http://localhost:3001");
  try {
    if (!configured || !/^https?:\/\/[^/?#\\\s]+\/?$/.test(configured)) throw new Error();
    const url = new URL(configured);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.hostname.includes("*") || url.hostname.endsWith(".railway.internal") ||
        (nodeEnv === "production" && !local && url.protocol !== "https:")) throw new Error();
    return Object.freeze({ url: url.origin, errorCode: null });
  } catch {
    return Object.freeze({ url: null, errorCode: "CONFIGURATION_INVALID" });
  }
}

// Literal property access is intentional: Next.js substitutes this public value
// at build time. No private environment configuration is imported into clients.
export function getRealtimeClientConfig(): RealtimeClientConfig {
  return loadRealtimeClientConfig(process.env.NEXT_PUBLIC_REALTIME_URL, process.env.NODE_ENV);
}
