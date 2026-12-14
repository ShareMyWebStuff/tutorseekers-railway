"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

export function useRequestScope() {
  const active = useRef(false);
  const controllers = useRef(new Map<string, AbortController>());
  useLayoutEffect(() => {
    const owned = controllers.current;
    active.current = true;
    return () => { active.current = false; for (const controller of owned.values()) controller.abort(); owned.clear(); };
  }, []);
  const cancel = useCallback((key: string) => { controllers.current.get(key)?.abort(); controllers.current.delete(key); }, []);
  const request = useCallback(async <Result,>(key: string, operation: (signal: AbortSignal) => Promise<Result>): Promise<Result> => {
    controllers.current.get(key)?.abort();
    const controller = new AbortController();
    controllers.current.set(key, controller);
    try {
      const result = await operation(controller.signal);
      if (!active.current || controller.signal.aborted || controllers.current.get(key) !== controller) throw new DOMException("Request cancelled", "AbortError");
      return result;
    } finally { if (controllers.current.get(key) === controller) controllers.current.delete(key); }
  }, []);
  return { request, cancel };
}
