import { presenceTiming } from "../../../../shared/realtime/presence-events";

export function createPresenceActivity(publish: { activity(): boolean; visibility(visible: boolean): boolean }, now: () => number = () => performance.now()) {
  let enabled = false;
  let visible = false;
  let reportedVisibility: boolean | null = null;
  let lastActivity = -Infinity;
  return {
    configure(value: { enabled: boolean; visible: boolean }) {
      if (enabled !== value.enabled) { lastActivity = -Infinity; reportedVisibility = null; }
      enabled = value.enabled; visible = value.visible;
      if (enabled && reportedVisibility !== visible && publish.visibility(visible)) reportedVisibility = visible;
    },
    input() {
      if (!enabled || !visible || now() - lastActivity < presenceTiming.activityMs) return false;
      if (!publish.activity()) return false;
      lastActivity = now(); return true;
    },
    dispose() { if (enabled && reportedVisibility !== false) publish.visibility(false); enabled = false; visible = false; reportedVisibility = null; lastActivity = -Infinity; },
  };
}
