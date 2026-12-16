export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.OPERATIONAL_METRICS_ENABLED === "true") {
    const { getWebObservability } = await import("../shared/server/web-observability");
    getWebObservability().start();
  }
}
