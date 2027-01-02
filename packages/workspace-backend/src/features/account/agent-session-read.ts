import type { AccountAgentSession } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { callerSession } from "./auth/rpc-session";

/**
 * The customer's assistant-connection session state, derived only from the
 * session `CallerContext` resolved for this call without writes or extra reads.
 * A guest, stale session, or unverified email counts as `signed-out`;
 * operational failures stay typed so the handler logs and refuses them as
 * `AccountAccessRefused`.
 */
export const readAgentSession = callerSession.pipe(
  Effect.map((session): AccountAgentSession => {
    if (session === null) return "signed-out";
    return session.deletionPending ? "deletion-pending" : "signed-in";
  }),
  Effect.catchTag("CallerEmailUnverified", () =>
    Effect.succeed<AccountAgentSession>("signed-out")
  )
);
