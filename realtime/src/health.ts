import type { IncomingMessage, ServerResponse } from "node:http";
import { uptime } from "node:process";

export function handleHealthRequest(request: IncomingMessage, response: ServerResponse, isShuttingDown: boolean): void {
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");

  if (request.method === "GET" && request.url?.split("?", 1)[0] === "/health") {
    response.statusCode = isShuttingDown ? 503 : 200;
    response.end(JSON.stringify({
      status: isShuttingDown ? "shutting_down" : "ok",
      service: "tutorseekers-realtime",
      uptime: Math.floor(uptime()),
      timestamp: new Date().toISOString(),
    }));
    return;
  }

  response.statusCode = 404;
  response.end(JSON.stringify({ error: "Not found" }));
}
