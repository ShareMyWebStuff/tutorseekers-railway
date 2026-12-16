"use client";

import { Button } from "../ui/button";
import { usePushNotifications } from "./push-provider";
import { EmailNotificationSettings } from "../email/notification-settings";

export function NotificationSettings({ accountUserId, accountSessionId }: { accountUserId: string; accountSessionId?: string }) {
  const { controller, state } = usePushNotifications(accountUserId);
  const status = state?.status;
  const busy = !!state?.operation;
  const available = !!controller && !!state && !state.suspended;
  const blocked = state?.capability.permission === "denied";
  const supported = state?.capability.supported;
  return <section aria-labelledby="notifications-heading" className="space-y-3 border-t border-border pt-5">
    <h2 id="notifications-heading" className="text-xl font-semibold">Notifications</h2>
    <label className="flex min-h-11 items-center justify-between gap-4 text-sm font-medium"><span>Browser notifications</span><input type="checkbox" checked={status?.browserNotificationsEnabled ?? false} disabled={!available || busy || !status || !status.eligible || !status.configured && !status.browserNotificationsEnabled} onChange={(event) => void controller?.setAccountEnabled(event.target.checked)} aria-describedby="notifications-help notifications-privacy notifications-account-state" className="size-5 shrink-0 accent-ink-navy focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring" /></label>
    <p id="notifications-help" className="text-sm leading-relaxed text-muted-foreground">Get a notification on this device when you receive a new message, even when TutorSeekers isn’t open.</p>
    <p id="notifications-privacy" className="text-sm leading-relaxed text-muted-foreground">Notifications won’t show message contents or who sent them.</p>
    <p id="notifications-account-state" className="text-sm text-muted-foreground">{!available || !status ? busy ? "Loading notification settings…" : "Notification settings are not available yet." : !status.eligible ? "Browser notifications are only available to eligible adult accounts." : !status.configured ? "Browser notifications are not available right now." : status.browserNotificationsEnabled ? "Browser notifications are enabled for your account." : "Browser notifications are disabled for your account."}</p>
    {available && state && <div className="space-y-3 rounded-lg border border-border bg-warm-ivory/50 p-3">
      <h3 className="text-sm font-semibold">This device</h3>
      <p role="status" className="text-sm leading-relaxed text-muted-foreground">{state.operation === "register" ? "Enabling notifications…" : state.capability.installationRequired ? "On supported iPhone and iPad versions, add TutorSeekers to your Home Screen using the Share menu, then open it there to enable notifications." : !supported ? "Browser notifications aren’t supported on this device or browser." : blocked ? "Notifications are blocked in your browser settings. Allow notifications for TutorSeekers to enable them." : state.device === "registered" ? "Notifications are enabled on this device." : "Notifications are not enabled on this device."}</p>
      {supported && !blocked && state.device !== "registered" && <Button type="button" disabled={busy || !status?.configured || !status.eligible || !status.browserNotificationsEnabled} onClick={() => void controller?.enableDevice()} className="min-h-11 h-auto w-full whitespace-normal px-3 py-2 text-left">Enable notifications on this device</Button>}
      {state.device === "registered" && <Button type="button" variant="outline" disabled={busy} onClick={() => void controller?.disableDevice()} className="min-h-11 h-auto w-full whitespace-normal px-3 py-2">Disable notifications on this device</Button>}
    </div>}
    {status && <p className="text-xs text-muted-foreground">{status.deviceCount} registered {status.deviceCount === 1 ? "device" : "devices"}.</p>}
    {available && status && (status.browserNotificationsEnabled || status.deviceCount > 0) && <Button type="button" variant="outline" disabled={busy} onClick={() => void controller?.disableAll()} className="min-h-11 h-auto w-full whitespace-normal px-3 py-2">Disable notifications on all devices</Button>}
    {busy && state.operation !== "register" && <p role="status" className="text-sm text-muted-foreground">{state.operation === "load" ? "Checking notification settings…" : "Saving notification setting…"}</p>}
    {!busy && state?.message && <p role="status" className="text-sm text-muted-foreground">{state.message}</p>}
    {state?.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
    {available && !busy && <Button type="button" variant="link" className="min-h-11 h-auto whitespace-normal px-0 text-left" onClick={() => void controller?.refresh(true)}>Refresh notification settings</Button>}
    {accountSessionId && <EmailNotificationSettings accountUserId={accountUserId} accountSessionId={accountSessionId} />}
  </section>;
}
