const authErrorMessages: Record<string, string> = {
  access_denied: "Google authentication was cancelled. You can try again or use your email and password.",
  signup_disabled: "We could not create your account with Google. Please try again.",
  account_not_linked: "An account already uses this email. Sign in with your email and password, then choose Connect Google on your account page.",
  email_does_not_match: "Choose the Google account with the same email address as your TutorSeekers account, then try connecting again.",
  email_mismatch: "Choose the Google account with the same email address as your TutorSeekers account, then try connecting again.",
  account_already_linked_to_different_user: "This Google account is already connected to another member. Sign in with that account or choose a different Google account.",
  social_account_already_linked: "This Google account is already connected to another member. Sign in with that account or choose a different Google account.",
  unable_to_link_account: "Google could not be connected. Sign in again, then retry Connect Google using the same email address.",
  linking_not_allowed: "Google could not be verified for this account. Sign in again, then retry Connect Google using the same email address.",
  session_expired: "Your session has expired. Sign in again, then retry Connect Google.",
  session_not_fresh: "Please sign in again before connecting Google.",
  unauthorized: "Please sign in again to continue.",
  email_not_verified: "Google could not verify your email address. Choose a verified Google account and try again.",
  email_not_found: "Google did not provide an email address. Choose a different Google account or register with email.",
  invalid_email_or_password: "The email or password is incorrect. Please try again.",
  invalid_password: "The email or password is incorrect. Please try again.",
  user_not_found: "The email or password is incorrect. Please try again.",
  user_already_exists: "An account already uses this email. Please sign in instead.",
  user_already_exists_use_another_email: "An account already uses this email. Please sign in instead.",
  password_too_short: "Use a password with at least 8 characters.",
  password_too_long: "Choose a shorter password and try again.",
  invalid_email: "Enter a valid email address.",
  too_many_requests: "There have been too many attempts. Please wait a moment and try again.",
  banned_user: "This account is unavailable. Please contact TutorSeekers for help.",
  user_banned: "This account is unavailable. Please contact TutorSeekers for help.",
};

const expiredOAuthErrors = new Set([
  "state_mismatch", "state_not_found", "state_expired", "state_invalid", "invalid_state", "invalid_callback_request",
  "state_security_mismatch", "invalid_code", "no_code", "nonce_binding_missing",
]);

export function authErrorMessage(errorCode: string | null | undefined, fallback = "We could not complete Google authentication. Please try again or use your email and password.") {
  if (!errorCode) return "";
  const code = errorCode.toLowerCase();
  if (expiredOAuthErrors.has(code)) {
    return "This Google authentication attempt has expired or is no longer valid. Please start again.";
  }
  return Object.hasOwn(authErrorMessages, code) ? authErrorMessages[code] : fallback;
}
