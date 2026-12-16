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
  ...botScreenedSignInPaths.map((path) => ({
    path: `/api/auth${path}` as const,
    method: "POST" as const,
  })),
] as const;
