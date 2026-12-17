export type AccountReturnToken = "messages" | "notifications" | "chat-administration" | "teaching-rooms" | "chat-rooms";

// Only explicit local destinations are supported. This value never becomes a
// free-form callback URL, even when supplied through an email or cached page.
export function accountReturnToken(value: unknown): AccountReturnToken | undefined {
  return value === "messages" || value === "notifications" || value === "chat-administration" || value === "teaching-rooms" || value === "chat-rooms" ? value : undefined;
}

export function accountReturnDestination(value: unknown): "/dashboard" | "/messages" | "/account#notifications-heading" | "/admin/chat-rooms" | "/tutor/chat-rooms" | "/chat-rooms" {
  const target = accountReturnToken(value);
  return target === "messages" ? "/messages" : target === "notifications" ? "/account#notifications-heading" : target === "chat-administration" ? "/admin/chat-rooms" : target === "teaching-rooms" ? "/tutor/chat-rooms" : target === "chat-rooms" ? "/chat-rooms" : "/dashboard";
}

export function accountEntryPath(register: boolean, value: unknown): string {
  const query = new URLSearchParams();
  if (register) query.set("mode", "register");
  const target = accountReturnToken(value);
  if (target) query.set("returnTo", target);
  return query.size ? `/account?${query}` : "/account";
}
