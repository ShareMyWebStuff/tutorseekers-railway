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
        if (target && events.commit === undefined && document.querySelector('article[data-message-id="' + target + '"]'))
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
  if (!(events.dom >= events.start) || stages.visible === undefined || stages.frameInterval === undefined || stages.layout === undefined)
    throw Error("Unconfirmed viewport");
  return stages;
}
