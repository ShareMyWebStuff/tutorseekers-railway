"use client";

import { useLayoutEffect, useState } from "react";
import { createMessageDraftState } from "../../lib/messaging/client/draft-state";

export function useMessageDrafts() {
  const [, render] = useState(0);
  const [store] = useState(() => createMessageDraftState(() => render((value) => value + 1)));
  useLayoutEffect(() => { store.activate(); return () => store.dispose(); }, [store]);
  return store.api;
}
