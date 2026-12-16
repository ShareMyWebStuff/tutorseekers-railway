export type MessageNotificationEmail = Readonly<{ subject: string; html: string; text: string }>;

function configuredOrigin(value: string): string {
  const url = new URL(value);
  if (!(["https:", "http:"].includes(url.protocol)) || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Invalid email application origin.");
  return url.origin;
}
const attribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderMessageNotificationEmail(baseUrl: string): MessageNotificationEmail {
  const origin = configuredOrigin(baseUrl);
  const messages = new URL("/messages", origin).href;
  const preferences = new URL("/account?returnTo=notifications#notifications-heading", origin).href;
  const logo = new URL("/tutorseekers-logo.png", origin).href;
  const subject = "You have unread messages on TutorSeekers";
  const text = ["TutorSeekers", "", "You have unread messages", "", "You have received new messages on TutorSeekers.", "Sign in to your account to read your messages and reply.", "", `View messages: ${messages}`, "", "You are receiving this email because message email notifications are enabled on your TutorSeekers account.", `Manage notification preferences: ${preferences}`].join("\n");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background-color:#FCF9F4;color:#0B2B42;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background-color:#FCF9F4"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:600px;border:1px solid #FFD28A;background-color:#FFFFFF">
<tr><td style="border-top:5px solid #FFB81C;padding:28px 24px 16px"><img src="${attribute(logo)}" width="240" alt="TutorSeekers" style="display:block;border:0;width:100%;max-width:240px;height:auto"></td></tr>
<tr><td style="padding:8px 24px 28px"><h1 style="margin:0 0 18px;font-size:26px;line-height:1.3;color:#0B2B42">You have unread messages</h1>
<p style="margin:0 0 12px;font-size:16px;line-height:1.6">You have received new messages on TutorSeekers.</p>
<p style="margin:0 0 24px;font-size:16px;line-height:1.6">Sign in to your account to read your messages and reply.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><td bgcolor="#FFB81C" style="border-radius:6px;background-color:#FFB81C"><a href="${attribute(messages)}" style="display:inline-block;padding:14px 22px;color:#0B2B42;font-size:16px;line-height:1.4;font-weight:bold;text-decoration:none">View messages</a></td></tr></table>
</td></tr><tr><td style="padding:20px 24px;background-color:#FCF9F4;border-top:1px solid #FFD28A">
<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#0B2B42">You are receiving this email because message email notifications are enabled on your TutorSeekers account.</p>
<a href="${attribute(preferences)}" style="font-size:14px;line-height:1.6;color:#0B2B42;text-decoration:underline">Manage notification preferences</a>
</td></tr></table></td></tr></table></body></html>`;
  return Object.freeze({ subject, html, text });
}
