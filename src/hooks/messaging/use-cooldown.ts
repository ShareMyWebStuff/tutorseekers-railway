"use client";

import { useCallback, useEffect, useState } from "react";

export function useCooldown() {
  const [deadline, setDeadline] = useState(0);
  useEffect(() => {
    if (!deadline) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => { const remaining = deadline - Date.now(); if (remaining <= 0) setDeadline(0); else timer = setTimeout(check, Math.min(2_147_483_647, remaining)); };
    check();
    return () => clearTimeout(timer);
  }, [deadline]);
  const begin = useCallback((delay: number) => setDeadline((value) => Math.max(value, Date.now() + delay)), []);
  return { blocked: deadline > 0, begin };
}
