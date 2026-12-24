import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { reportAnswer } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq } from "drizzle-orm";
import { Effect, Match, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { passAdministrationChanges, passPurchases } from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import {
  ensurePassHolderAccount,
  findPassHolderAccount,
} from "../../account/backend/customer-account-by-email";
import { CoworkPassesReleaseGate } from "../backend/cowork-passes-release-gate";
import type { UnlimitedPassAdmissionError } from "../backend/unlimited-pass-orders";
import { resolvePassHolderCustomer } from "../backend/unlimited-pass-purchase";
import { applyPackAdjustment } from "./apply-pass-adjustment";
import { beginUnlimitedPassChange } from "./begin-unlimited-pass-change";
import { completePassChange } from "./complete-pass-change";
import { grantPass } from "./grant-pass";
import type { passActionInputSchema } from "./pass-action-input";
import {
  isPassChangeBeingUndone,
  PassChangeRefused,
} from "./pass-change-records";

const admissionRefusals = {
  "holder-unavailable": "holder-unavailable",
  "overlapping-pass": "overlapping-pass",
  "renewal-unavailable": "changed",
  "draft-changed": "changed",
  "purchase-conflict": "changed",
} as const satisfies Record<
  UnlimitedPassAdmissionError["reason"],
  PassChangeRefused["reason"]
>;

const passChangeStatus = (change: {
  readonly completedAt: Temporal.Instant | null;
  readonly failedAt: Temporal.Instant | null;
}) => {
  if (change.completedAt) return "completed" as const;
  if (change.failedAt) return "failed" as const;
  return "pending" as const;
};

const passChangeFailed = { failed: "PassChangeFailed" } as const;

/**
 * Grants, reassigns, shortens or cancels a pass as the current administrator
 * asked, then waits briefly for the change to settle. A pass change the
 * released passes area doesn't offer reads as a missing pass.
 */
export const changePass = Effect.fn("changePass")(function* (
  { requestId, reason, change }: typeof passActionInputSchema.Type,
  locale: SupportedLocale
) {
  const gate = yield* CoworkPassesReleaseGate;
  if (!(yield* gate.isOpen))
    return yield* new PassChangeRefused({ reason: "not-found" });
  const { db, transaction } = yield* WorkspaceDatabase;
  const resolveHolder = Effect.fnUntraced(function* (email: string) {
    const holder =
      (yield* findPassHolderAccount(email)) ??
      (yield* transaction(ensurePassHolderAccount(email)));
    if (!holder)
      return yield* new PassChangeRefused({ reason: "holder-unavailable" });
    return holder;
  });
  const record = yield* Effect.gen(function* () {
    if (change._tag === "grant") {
      return yield* grantPass(
        {
          requestId,
          reason,
          passId: orderIdSchema.make(requestId),
          change: {
            _tag: "grant",
            selection: change.selection,
            holderAccountId: yield* resolveHolder(change.email),
          },
        },
        locale,
        change.recipientName
      );
    }
    const [pass] = yield* db
      .select({ product: passPurchases.product })
      .from(passPurchases)
      .where(eq(passPurchases.id, change.passId));
    if (!pass) return yield* new PassChangeRefused({ reason: "not-found" });
    if (change._tag === "reassign") {
      const holderAccountId = yield* resolveHolder(change.email);
      const holderCustomerId =
        pass.product === "unlimited"
          ? yield* resolvePassHolderCustomer({
              accountId: holderAccountId,
              email: change.email,
              recipientName: change.recipientName,
            }).pipe(
              WorkspaceLockSections.unlimitedGiftCustomer(holderAccountId)
            )
          : undefined;
      const input = {
        requestId,
        reason,
        passId: change.passId,
        change: {
          _tag: "reassign" as const,
          expectedHolderAccountId: change.expectedHolderAccountId,
          expectedHolderVersion: change.expectedHolderVersion,
          holderAccountId,
          ...(holderCustomerId && { holderCustomerId }),
        },
      };
      return pass.product === "unlimited"
        ? yield* beginUnlimitedPassChange(input)
        : yield* applyPackAdjustment(input);
    }
    const input = { requestId, reason, passId: change.passId, change };
    return pass.product === "unlimited"
      ? yield* beginUnlimitedPassChange(input)
      : yield* applyPackAdjustment(input);
  }).pipe(
    Effect.catchTags({
      UnlimitedPassCapacityUnavailable: () =>
        Effect.fail(new PassChangeRefused({ reason: "capacity" })),
      UnlimitedPassAdmissionError: ({ reason }) =>
        Effect.fail(
          new PassChangeRefused({ reason: admissionRefusals[reason] })
        ),
    })
  );
  const attempt =
    passChangeStatus(record) === "pending"
      ? yield* completePassChange(record).pipe(
          Effect.timeout("16 seconds"),
          Effect.result
        )
      : Result.succeed(record);
  const refused =
    Result.isFailure(attempt) &&
    (attempt.failure._tag === "PassChangeRefused" ||
      attempt.failure._tag === "UnlimitedPassAdmissionError");
  // The attempt saves its decisions as it goes, also when it is cut short.
  const [latest] = yield* db
    .select({ change: passAdministrationChanges, pass: passPurchases })
    .from(passAdministrationChanges)
    .innerJoin(
      passPurchases,
      eq(passPurchases.id, passAdministrationChanges.passId)
    )
    .where(eq(passAdministrationChanges.requestId, record.requestId));
  if (!latest) return yield* new PassChangeRefused({ reason: "not-found" });
  const status = passChangeStatus(latest.change);
  const now = yield* currentInstant;
  yield* reportAnswer(status, {
    completed: "changed",
    failed: passChangeFailed,
    // Staff see it as pending; the record says whether it can still be made.
    pending: Match.value({
      undone: isPassChangeBeingUndone(latest.change, latest.pass, now),
      refused,
    }).pipe(
      Match.when({ undone: true }, () => passChangeFailed),
      Match.when({ refused: true }, () => ({ failed: "PassChangeRefused" })),
      Match.orElse(() => "under-way" as const)
    ),
  });
  return { passId: record.passId, status };
});
