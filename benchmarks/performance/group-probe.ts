// Installed before application code in a disposable fictional browser context.
// IDs stay inside the page. Only bounded numeric/enum diagnostics are exported.
export function navigationProbe() {
  type Target = { room: string; key: string; epoch: number; document: number };
  const field = "ts-navigation-target";
  let target: Target | undefined;
  let times: Record<string, number> = {},
    counts: Record<string, number> = {},
    calls: { kind: string; start: number; end: number; status: number; retry: number }[] = [];
  let ack = "",
    sid = "",
    live = false,
    frame = 0,
    previousTop: number | undefined;
  const elapsed = () => performance.timeOrigin + performance.now() - (target?.epoch ?? 0);
  const tick = (key: string) => {
    if (target) times[key] ??= elapsed();
  };
  const count = (key: string) => {
    if (target) counts[key] = (counts[key] ?? 0) + 1;
  };
  const match = () => target && location.pathname === "/chat-rooms/" + target.room + "/chat";
  function start(value: Target) {
    times = {};
    counts = {};
    calls = [];
    ack = "";
    sid = "";
    previousTop = undefined;
    target = value;
    if (live) times.reused = 0;
  }
  const raw = sessionStorage.getItem(field);
  if (raw) {
    start(JSON.parse(raw));
    tick("script");
    const exit = sessionStorage.getItem("ts-navigation-exit");
    if (exit) Object.assign(times, JSON.parse(exit));
    sessionStorage.removeItem("ts-navigation-exit");
  }
  // The outgoing page can occupy Chromium's main thread after the new
  // document has arrived. Keep only event offsets for that transition.
  window.addEventListener("pagehide", () => {
    if (!target || match()) return;
    const hide = elapsed();
    sessionStorage.setItem("ts-navigation-exit", JSON.stringify({ hide }));
    document.addEventListener(
      "visibilitychange",
      () => {
        sessionStorage.setItem("ts-navigation-exit", JSON.stringify({ hide, hidden: elapsed() }));
      },
      { once: true },
    );
  });
  const arm = (room: string, key: string, click: boolean) => {
    const begin = () => {
      start({ room, key, epoch: performance.timeOrigin + performance.now(), document: performance.timeOrigin });
      sessionStorage.setItem(field, JSON.stringify(target));
    };
    if (click) document.addEventListener("click", begin, { once: true, capture: true });
    else begin();
  };
  function packet(value: unknown, out: boolean) {
    if (typeof value !== "string") return;
    for (const item of value.split("\x1e")) {
      if (!out && item.startsWith("40{")) {
        live = true;
        tick("socket");
      }
      if (!target || !item.startsWith(out ? "42" : "43")) continue;
      const first = item.indexOf("[");
      if (first < 0) continue;
      const id = item.slice(2, first);
      try {
        const parts = JSON.parse(item.slice(first));
        if (out && parts[0] === "chat:room:subscribe" && parts[1]?.roomId === target.room) {
          tick("subscribe");
          count("subscribe");
          ack = id;
          sid = parts[1].subscriptionId;
        }
        if (
          !out &&
          ack &&
          id === ack &&
          parts[0]?.ok === true &&
          parts[0].roomId === target.room &&
          parts[0].subscriptionId === sid
        )
          tick("ack");
      } catch {
        /* Ignore other transport packets. */
      }
    }
  }
  const wsSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (value) {
    packet(value, true);
    return wsSend.call(this, value);
  };
  window.WebSocket = new Proxy(WebSocket, {
    construct(base, args) {
      const socket = Reflect.construct(base, args) as WebSocket;
      tick("transport");
      socket.addEventListener("message", (e) => packet(e.data, false));
      socket.addEventListener("close", () => {
        live = false;
        count("disconnect");
      });
      return socket;
    },
  });
  const xhr = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    packet(body, true);
    this.addEventListener(
      "load",
      () => {
        if (this.responseURL.includes("/socket.io/") && (!this.responseType || this.responseType === "text"))
          packet(this.responseText, false);
      },
      { once: true },
    );
    return xhr.call(this, body);
  };
  const fetch = window.fetch;
  window.fetch = async (...args) => {
    const input = args[0];
    const u = new URL(input instanceof Request ? input.url : String(input), location.href);
    const path = u.pathname;
    const own = target && path.startsWith("/api/chat-rooms/" + target.room + "/");
    const kind =
      path === "/api/auth/get-session"
        ? "session"
        : path === "/api/realtime/ticket"
          ? "ticket"
          : own && path.endsWith("/messages")
            ? "history"
            : own && path.endsWith("/messages/reconcile")
              ? "reconcile"
              : own && path.endsWith("/unread")
                ? "unread"
                : target && path === "/chat-rooms/" + target.room + "/chat"
                  ? "route"
                  : path.startsWith("/api/chat-rooms/")
                    ? "other"
                    : "";
    if (!kind || !target) return fetch(...args);
    const owner = target;
    const row = { kind, start: elapsed(), end: 0, status: 0, retry: 0 };
    if (calls.length < 96) calls.push(row);
    tick(kind + "Start");
    count(kind);
    try {
      const result = await fetch(...args);
      if (owner === target) {
        row.status = result.status;
        row.end = elapsed();
        if (result.status === 429) {
          count("limited");
          row.retry = Number(result.headers.get("retry-after") ?? result.headers.get("x-retry-after")) || 0;
        } else if (result.status === 503) count("unavailable");
        else if (!result.ok) count("failed");
        if (result.ok) tick(kind + "Headers");
      }
      return result;
    } catch (error) {
      if (owner === target) {
        count(error instanceof Error && error.name === "AbortError" ? "cancelled" : "failed");
        row.end = elapsed();
      }
      throw error;
    }
  };
  new PerformanceObserver((list) => {
    if (!target) return;
    for (const item of list.getEntries()) {
      const offset = performance.timeOrigin - target.epoch;
      if (offset + item.startTime < 0) continue;
      if (item.entryType === "longtask") {
        count("longTasks");
        counts.busyMs = (counts.busyMs ?? 0) + item.duration;
        continue;
      }
      const url = new URL(item.name, location.href);
      const path = url.pathname,
        end = offset + (item as PerformanceResourceTiming).responseEnd;
      if (path.includes("/socket.io/"))
        times.transport = Math.min(times.transport ?? Infinity, offset + item.startTime);
      if (path.endsWith(".js") && times.content === undefined) times.js = Math.max(times.js ?? 0, end);
      if (path.endsWith("/" + target.room + "/messages")) {
        times.historyEnd ??= end;
        counts.historyBytes = (item as PerformanceResourceTiming).decodedBodySize;
      }
      if (path.endsWith("/" + target.room + "/messages/reconcile")) {
        times.reconcileEnd ??= end;
        counts.historyBytes ??= (item as PerformanceResourceTiming).decodedBodySize;
      }
      if (path.endsWith("/" + target.room + "/unread")) times.unreadEnd ??= end;
      if (path.endsWith("/get-session")) times.sessionEnd ??= end;
      if (path.endsWith("/realtime/ticket")) times.ticketEnd ??= end;
    }
  }).observe({ entryTypes: ["resource", "longtask"] });
  const article = () =>
    match()
      ? document.querySelector<HTMLElement>(
          '[aria-label="Room message history"] article[data-message-id="' + target!.key + '"]',
        )
      : null;
  const commit = () => {
    if (!target) return;
    count("commits");
    tick("firstCommit");
    if (article()) tick("commit");
  };
  const inspect = () => {
    if (!match()) return;
    const found = article();
    if (found && times.dom === undefined) {
      tick("dom");
      const owner = target;
      const check = () => {
        if (target !== owner || !match()) return;
        const el = article();
        if (!el) {
          previousTop = undefined;
          frame = requestAnimationFrame(check);
          return;
        }
        const b = el.getBoundingClientRect();
        const visible =
          !document.hidden &&
          b.width > 0 &&
          b.height > 0 &&
          [0.5, 0.25, 0.75].some((f) => el.contains(document.elementFromPoint(b.x + b.width * f, b.y + b.height / 2)));
        if (!visible) {
          counts.offscreenTop = Math.round(b.top);
          counts.offscreenBottom = Math.round(b.bottom);
          const h = el.closest('[aria-label="Room message history"]');
          if (h) {
            counts.gap = Math.round(h.scrollHeight - h.scrollTop - h.clientHeight);
            counts.historyBottom = Math.round(h.getBoundingClientRect().bottom);
            counts.divider = Number(!!h.querySelector("[data-unread-divider]"));
          }
        }
        if (visible) {
          tick("content");
          if (previousTop === b.top) {
            tick("viewport");
            return;
          }
        }
        previousTop = visible ? b.top : undefined;
        frame = requestAnimationFrame(check);
      };
      frame = requestAnimationFrame(check);
    }
    if (found && document.querySelector("textarea#room-message:enabled:not([readonly])")?.getClientRects().length)
      tick("composer");
    if (
      times.ready === undefined &&
      found &&
      [...document.querySelectorAll("p[role=status]")].some(
        (el) => el.textContent === "Live updates connected" && el.getClientRects().length > 0,
      )
    )
      tick("ready");
  };
  new MutationObserver(inspect).observe(document, {
    characterData: true,
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["disabled", "readonly"],
  });
  function snapshot() {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
    if (target && nav && target.document !== performance.timeOrigin) {
      const offset = performance.timeOrigin - target.epoch;
      times.documentRequest = offset + nav.requestStart;
      times.documentEnd = offset + nav.responseEnd;
      times.domInteractive = offset + nav.domInteractive;
      times.responseStart = offset + nav.responseStart;
      if (nav.unloadEventStart) times.unload = offset + nav.unloadEventStart;
    }
    return {
      times,
      counts,
      calls,
      matched: !!article(),
      dom: document.getElementsByTagName("*").length,
      heap: Reflect.get(performance, "memory")?.usedJSHeapSize,
    };
  }
  Reflect.set(window, "navigationProbe", {
    arm,
    older(room: string, key: string) {
      start({ room, key, epoch: performance.timeOrigin + performance.now(), document: performance.timeOrigin });
      document.addEventListener("click", () => tick("click"), { once: true, capture: true });
    },
    commit,
    snapshot,
    stop() {
      target = undefined;
      cancelAnimationFrame(frame);
      sessionStorage.removeItem(field);
    },
  });
}

// Installed by Playwright before page scripts. Keep monotonic times in this
// document only. No message text, headers or URLs leave the observer.
export function browserProbe() {
  const now = () => performance.now();
  const counters = { requests: 0, limits: 0, formats: 0, tasks: 0, taskMs: 0, history: 0 };
  let events: Record<string, number> = {};
  const record = (name: string) => {
    events[name] ??= now();
  };
  const formats = Intl.DateTimeFormat;
  Intl.DateTimeFormat = new Proxy(formats, {
    construct(target, args) {
      counters.formats++;
      return Reflect.construct(target, args);
    },
  });
  window.WebSocket = new Proxy(WebSocket, {
    construct(target, args) {
      const socket = Reflect.construct(target, args) as WebSocket;
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string" && event.data.includes('"chat:room:changed"')) record("wake");
      });
      return socket;
    },
  });
  const fetch = window.fetch;
  window.fetch = async (...args) => {
    const request = args[0];
    const url = new URL(request instanceof Request ? request.url : String(request), location.href);
    const reconcile = url.pathname.endsWith("/messages/reconcile");
    if (url.pathname.startsWith("/api/chat-rooms/")) counters.requests++;
    if (reconcile) record("request");
    const response = await fetch(...args);
    if (response.status === 429) counters.limits++;
    if (reconcile) record("headers");
    return response;
  };
  new PerformanceObserver((list) => {
    for (const item of list.getEntries()) {
      if (item.entryType === "longtask") {
        counters.tasks++;
        counters.taskMs += item.duration;
        continue;
      }
      if (item.name.includes("/messages/reconcile") && item.startTime >= (events.start ?? Infinity)) {
        events.response ??= (item as PerformanceResourceTiming).responseEnd;
      }
      if (item.name.includes("/messages?")) counters.history++;
    }
  }).observe({ entryTypes: ["resource", "longtask"] });
  let target = "",
    mutation: MutationObserver | undefined;
  // Listen only in the isolated Chromium page, without retaining React roots.
  // An insertion can precede the commit callback and observer delivery.
  if (!Reflect.has(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__")) {
    let renderer = 0;
    Reflect.set(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
      supportsFiber: true,
      inject: () => ++renderer,
      onCommitFiberUnmount() {},
      onCommitFiberRoot() {
        Reflect.get(window, "navigationProbe")?.commit();
        if (
          target &&
          events.commit === undefined &&
          document.querySelector('article[data-message-id="' + target + '"]')
        )
          record("commit");
      },
    });
  }
  const select = () => {
    if (!target) return;
    const found = document.querySelector<HTMLElement>('article[data-message-id="' + target + '"]');
    if (!found) return;
    record("dom");
    mutation?.disconnect();
    const visible = () => {
      if (!found.isConnected || found.dataset.messageId !== target || !target) return;
      const bounds = found.getBoundingClientRect();
      const x = bounds.left + bounds.width / 2,
        y = bounds.top + bounds.height / 2;
      if (
        !document.hidden &&
        bounds.width > 0 &&
        bounds.height > 0 &&
        found.contains(document.elementFromPoint(x, y))
      ) {
        if (events.frame !== undefined) {
          record("present");
          return;
        }
        record("frame");
      } else delete events.frame;
      requestAnimationFrame(visible);
    };
    requestAnimationFrame(visible);
  };
  Reflect.set(window, "roomProbe", {
    start() {
      target = "";
      events = { start: now() };
      mutation?.disconnect();
    },
    watch(id: string) {
      target = id;
      mutation = new MutationObserver(select);
      mutation.observe(document, { childList: true, subtree: true });
      select();
    },
    report() {
      return {
        events,
        counters,
        dom: document.getElementsByTagName("*").length,
        heap: Reflect.get(performance, "memory")?.usedJSHeapSize,
      };
    },
  });
}

export function quantiles(input: number[]) {
  if (input.some((n) => !Number.isFinite(n) || n < 0)) throw Error("Invalid latency");
  if (!input.length) return { n: 0, p99: undefined };
  const v = [...input].sort((a, b) => a - b);
  const at = (p: number) => Math.round(v[Math.ceil(v.length * p) - 1] * 100) / 100;
  return {
    n: v.length,
    min: v[0],
    median: at(0.5),
    p95: at(0.95),
    ...(v.length >= 100 ? { p99: at(0.99) } : {}),
    max: v.at(-1),
  };
}
export function deliveryStages(events: Record<string, number>) {
  const stages: Record<string, number> = {};
  for (const [key, a, b] of [
    ["visible", "start", "present"],
    ["hint", "start", "wake"],
    ["pacing", "wake", "request"],
    ["authoritative", "request", "response"],
    ["responseToCommit", "response", "commit"],
    ["responseToDom", "response", "dom"],
    ["layout", "dom", "frame"],
    ["frameInterval", "frame", "present"],
  ]) {
    const elapsed = events[b] - events[a];
    if (Number.isFinite(elapsed) && elapsed >= 0) stages[key] = elapsed;
  }
  if (
    !(events.dom >= events.start) ||
    stages.visible === undefined ||
    stages.frameInterval === undefined ||
    stages.layout === undefined
  )
    throw Error("Unconfirmed viewport");
  return stages;
}
