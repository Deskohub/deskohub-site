import type { MagicLinkOperation } from "./rate-budget";
import type { WorkspaceE2EAccountLifecycleHandoff } from "./types";

export const workspaceE2EAccountCaseIds = [
  "account-anonymous-redirect",
  "account-sign-in-form",
  "account-sign-in-code",
  "account-magic-link-delivery",
  "account-profile-completion",
  "account-reservation-transitions",
  "account-data-export",
  "account-contract-withdrawal",
  "account-deletion-marker-reauth",
  "account-session-lifecycle",
  "account-deletion-and-reactivation",
  "account-passkey-sign-in",
  "account-passkey-management",
  "account-locale-preference",
  "account-linking-variants",
] as const;

export type WorkspaceE2EAccountCaseId =
  (typeof workspaceE2EAccountCaseIds)[number];

/**
 * The magic-link operations each account case spends, in the order it spends
 * them. Every case shares the runner's egress IP, so the whole serial lane
 * draws on one Better Auth rate window per magic-link path; a different
 * synthetic identity does not change that limiter key. The catalog test
 * replays this ledger through the real budget and fails if the lane would
 * wait out a quiet window, and the case factory test proves each executed
 * case spends exactly its entry. A new link must fit the remaining budget or
 * reuse a session or link the lane already spends.
 */
export const workspaceE2EAccountMagicLinkLedger = {
  "account-anonymous-redirect": [],
  // The main recipient's first link and a second unknown email, unconsumed
  // unless sign-in codes are on.
  "account-sign-in-form": ["send", "send"],
  // Enters the second unknown email's code. Code sign-in has its own Better
  // Auth path and limit (ten per ten minutes), and the case uses two.
  "account-sign-in-code": [],
  "account-magic-link-delivery": ["verify"],
  "account-profile-completion": [],
  "account-reservation-transitions": [],
  // Reuses the linked main account's session; the signed-out request opens
  // no sign-in.
  "account-data-export": [],
  // Reuses the linked main account's session.
  "account-contract-withdrawal": [],
  "account-deletion-marker-reauth": ["send"],
  // The reauthentication sign-in, which must land on the pending account's
  // saved Czech site from its English callback.
  "account-session-lifecycle": ["verify"],
  // The cross-browser sign-in: the assistant's browser requests the link,
  // the lane browser opens it, and the assistant's browser replays it into
  // the rejected-link card. With passkeys on, the reactivation sign-in also
  // creates the prompt passkey, so the passkey cases spend no link of their
  // own.
  "account-deletion-and-reactivation": ["send", "verify", "verify"],
  // Passkey sign-in and passkey reauthentication send no email.
  "account-passkey-sign-in": [],
  "account-passkey-management": [],
  // Reuses the session the reactivation or passkey sign-in opened; the
  // saved-locale sign-in landing is proved by the session-lifecycle
  // reauthentication.
  "account-locale-preference": [],
  "account-linking-variants": [],
} as const satisfies Readonly<
  Record<WorkspaceE2EAccountCaseId, readonly MagicLinkOperation[]>
>;

const workspaceE2EAccountPasskeyCaseIds: readonly WorkspaceE2EAccountCaseId[] =
  ["account-passkey-sign-in", "account-passkey-management"];

/**
 * Why the lane skips a case on this preview, if it does. The sign-in code
 * case needs the code step the preview's `login_email_code` flag adds, and
 * the passkey cases need the passkey sign-in its `login_passkeys` flag adds.
 * The sign-in form case records both from what the preview showed. The
 * withdrawal case needs `online_withdrawal`, which only the page of its own
 * paid reservation shows, so the lane asks again once that case has looked.
 */
export const workspaceE2EAccountCaseSkipReason = (
  caseId: WorkspaceE2EAccountCaseId,
  handoff: Pick<
    WorkspaceE2EAccountLifecycleHandoff,
    "onlineWithdrawal" | "passkeySignIn" | "signInConfirmation"
  >
): string | undefined => {
  if (
    caseId === "account-sign-in-code" &&
    handoff.signInConfirmation === "inbox"
  )
    return "Sign-in codes (login_email_code) are off on this preview";
  if (
    workspaceE2EAccountPasskeyCaseIds.includes(caseId) &&
    handoff.passkeySignIn === "absent"
  )
    return "Passkeys (login_passkeys) are off on this preview";
  if (
    caseId === "account-contract-withdrawal" &&
    handoff.onlineWithdrawal === "absent"
  )
    return "Online withdrawal (online_withdrawal) is off on this preview";
  return undefined;
};
