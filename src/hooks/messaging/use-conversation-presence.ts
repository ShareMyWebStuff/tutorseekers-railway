"use client";

import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { usePresenceController } from "../../components/presence/presence-provider";

export function useConversationPresence(selectedId: string | null) {
  const controller = usePresenceController();
  const owner = useMemo(() => ({ controller }), [controller]);
  const [visible, setVisible] = useState<readonly string[]>([]);
  const onVisible = useCallback((ids: readonly string[]) => setVisible((previous) => JSON.stringify(previous) === JSON.stringify(ids) ? previous : ids), []);
  useLayoutEffect(() => { controller?.watch(owner, [...new Set([...(selectedId ? [selectedId] : []), ...visible])].slice(0, 50)); }, [controller, owner, selectedId, visible]);
  useLayoutEffect(() => () => controller?.unwatch(owner), [controller, owner]);
  return onVisible;
}
