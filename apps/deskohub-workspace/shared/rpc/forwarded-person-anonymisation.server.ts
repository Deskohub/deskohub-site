import "server-only";

import type { PersonAnonymisationRequest } from "@deskohub/workspace-rpc";
import { Cause, Effect } from "effect";
import { findNextControlFlow } from "@/shared/backend/workspace-effect";

type Anonymisation = typeof PersonAnonymisationRequest.Type;

const operations = {
  "deleted-account": "account.deletion",
  "withdrawn-account": "account.analytics-withdrawal",
} as const satisfies Record<Anonymisation["reason"], string>;

/**
 * Schedules the anonymisation a forwarded exchange requested. The deletion or
 * withdrawal already happened, so its response stands: a failure to schedule
 * is only logged. Interruption and Next.js control flow propagate.
 */
const anonymiseForwardedPerson = (requested: Anonymisation) =>
  Effect.promise(
    () => import("@/features/account/backend/person-anonymisation.server")
  ).pipe(
    Effect.flatMap(({ anonymisePerson }) => anonymisePerson(requested)),
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) || findNextControlFlow(cause) !== undefined
        ? Effect.failCause(cause)
        : Effect.logError("A forwarded account's person was not anonymised.", {
            code: `${operations[requested.reason]}.forwarded-anonymisation-failed`,
          })
    )
  );

/**
 * Runs the anonymisation a forwarded exchange requested. `owed` is what the
 * exchange's answer shows it should have requested: a backend older than this
 * deployment deletes or withdraws without reporting it, and that miss is
 * logged.
 */
export const settleForwardedAnonymisation = (
  requested: Anonymisation | undefined,
  owed: Anonymisation["reason"] | undefined
) => {
  if (requested) return anonymiseForwardedPerson(requested);
  if (!owed) return Effect.void;
  return Effect.logError("A forwarded account requested no anonymisation.", {
    code: `${operations[owed]}.forwarded-anonymisation-missing`,
  });
};
