"use client";

import { useEffect, type RefObject } from "react";
import type { MessagingConversationSummary } from "../../../shared/messaging";

export function useVisiblePresenceRows(viewport: RefObject<HTMLDivElement | null>, items: readonly MessagingConversationSummary[], onVisible?: (ids: readonly string[]) => void) {
  const idsKey = items.filter((item) => item.conversationType === "direct" && item.status === "active").map((item) => item.id).join("|");
  useEffect(() => {
    const root = viewport.current;
    if (!root || !onVisible) return;
    let active = true;
    const eligible = new Set(idsKey ? idsKey.split("|") : []);
    const visible = new Set<string>();
    const publish = () => { if (active) onVisible([...eligible].filter((id) => visible.has(id)).slice(0, 50)); };
    const measure = () => {
      if (!active) return;
      visible.clear(); const bounds = root.getBoundingClientRect();
      if (document.visibilityState === "visible" && bounds.width > 0 && bounds.height > 0) {
        for (const node of root.querySelectorAll<HTMLElement>("[data-conversation-id]")) {
          const box = node.getBoundingClientRect(); const id = node.dataset.conversationId!;
          if (eligible.has(id) && box.bottom > Math.max(0, bounds.top) - 80 && box.top < Math.min(window.innerHeight, bounds.bottom) + 80) visible.add(id);
        }
      }
      publish();
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      if (!active) return;
      for (const entry of entries) { const id = (entry.target as HTMLElement).dataset.conversationId!; if (entry.isIntersecting && document.visibilityState === "visible") visible.add(id); else visible.delete(id); }
      publish();
    }, { root, rootMargin: "80px 0px", threshold: 0 });
    for (const node of root.querySelectorAll<HTMLElement>("[data-conversation-id]")) if (eligible.has(node.dataset.conversationId!)) observer?.observe(node);
    document.addEventListener("visibilitychange", measure); window.addEventListener("resize", measure);
    if (!observer) root.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => { active = false; observer?.disconnect(); document.removeEventListener("visibilitychange", measure); window.removeEventListener("resize", measure); root.removeEventListener("scroll", measure); onVisible([]); };
  }, [viewport, idsKey, onVisible]);
}
