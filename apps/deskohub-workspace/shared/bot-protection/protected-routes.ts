/**
 * Requests the browser sends with a BotID challenge. A Server Action posts to
 * the page that invokes it, so every page whose action calls `verifyHuman`
 * must be listed: BotID rejects a protected action's request that arrives
 * without the challenge as an unverified bot.
 */
export const botIdProtectedRoutes = [
  { path: "/*/contact", method: "POST" },
  { path: "/*/reservation/cowork", method: "POST" },
  { path: "/*/reservation/meeting-room", method: "POST" },
  { path: "/*/reservation/office", method: "POST" },
  { path: "/*/reservation/table", method: "POST" },
  { path: "/*/checkout/pay", method: "POST" },
  { path: "/*/reservation/invoice/*", method: "POST" },
  // Verified in the Better Auth guard for every sign-in email, code
  // sign-in, review login password sign-in, and Google sign-in.
  { path: "/api/auth/sign-in/magic-link", method: "POST" },
  { path: "/api/auth/sign-in/email-otp", method: "POST" },
  { path: "/api/auth/sign-in/email", method: "POST" },
  { path: "/api/auth/sign-in/social", method: "POST" },
] as const;
