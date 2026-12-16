/**
 * The Better Auth sign-in routes whose every request BotID screens: the
 * sign-in email, code sign-in, review-login password sign-in, and the start
 * of Google sign-in. The auth guard verifies them, the frontend gateway
 * screens them before forwarding, and the browser sends its BotID challenge
 * with each.
 */
export const botScreenedSignInPaths = [
  "/sign-in/magic-link",
  "/sign-in/email-otp",
  "/sign-in/email",
  "/sign-in/social",
] as const;
