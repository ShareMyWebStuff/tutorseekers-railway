"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";

type Draft = { body: string; fingerprint?: string; clientMessageId?: string };
export function useMessageDrafts() {
  const drafts = useRef(new Map<string, Draft>());
  const alive = useRef(false);
  useLayoutEffect(() => { const owned = drafts.current; alive.current = true; return () => { alive.current = false; owned.clear(); }; }, []);
  const [, render] = useState(0);
  const set = useCallback((id: string, body: string) => {
    if (!alive.current) return;
    const existing = drafts.current.get(id);
    drafts.current.delete(id);
    drafts.current.set(id, { ...existing, body });
    while (drafts.current.size > 20) drafts.current.delete(drafts.current.keys().next().value!);
    render((value) => value + 1);
  }, []);
  const clear = useCallback((id?: string) => { if (id) drafts.current.delete(id); else drafts.current.clear(); render((value) => value + 1); }, []);
  const submission = useCallback((id: string) => {
    if (!alive.current) throw new DOMException("Draft expired", "AbortError");
    const draft = drafts.current.get(id) ?? { body: "" };
    if (draft.fingerprint !== draft.body || !draft.clientMessageId) { draft.fingerprint = draft.body; draft.clientMessageId = crypto.randomUUID(); drafts.current.set(id, draft); }
    while (drafts.current.size > 20) drafts.current.delete(drafts.current.keys().next().value!);
    return { body: draft.body, clientMessageId: draft.clientMessageId };
  }, []);
  return { get: (id: string) => drafts.current.get(id)?.body ?? "", set, clear, submission };
}
