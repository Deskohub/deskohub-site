import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { getEntryPackValidity } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { getWorkspaceAvailabilityRange } from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  currentInstant,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import { orders, passPurchases } from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { findPurchaseLoginEmail } from "../../account/backend/customer-account-by-email";
import { CurrentAdministrator } from "../../administrators/backend/current-administrator";
import { queueInitialEntryPackGift } from "../backend/entry-pack-gift";
import { withUnlimitedPassCapacity } from "../backend/unlimited-pass-capacity";
import { recordUnlimitedPassOrder } from "../backend/unlimited-pass-orders";
import { resolvePassHolderCustomer } from "../backend/unlimited-pass-purchase";
import type { PassChangeRequest } from "./pass-change";
import {
  admitNewHolder,
  insertPassChange,
  PassChangeRefused,
  readPassChangeReplay,
} from "./pass-change-records";

type GrantRequest = PassChangeRequest & {
  readonly change: Extract<PassChangeRequest["change"], { _tag: "grant" }>;
};

/** `newLoginEmail` is the address of a holder who has no login yet. */
export const grantPass = Effect.fn("grantPass")(function* (
  input: GrantRequest,
  locale: SupportedLocale,
  recipientName?: string,
  newLoginEmail?: string
) {
  const actor = yield* CurrentAdministrator;
  const { transaction } = yield* WorkspaceDatabase;

  return yield* Effect.gen(function* () {
    const existing = yield* transaction(
      readPassChangeReplay(input, actor.accountId, newLoginEmail)
    );
    if (existing) return existing;
    const { holderAccountId, selection } = input.change;
    const now = yield* currentInstant;
    const today = getWorkspaceDate(now).toString();
    if (
      !("kind" in selection) &&
      (selection.startDate < today ||
        selection.startDate > getWorkspaceAvailabilityRange(today).to)
    )
      return yield* new PassChangeRefused({ reason: "invalid-validity" });

    const email =
      newLoginEmail ?? (yield* findPurchaseLoginEmail(holderAccountId));
    if (!email)
      return yield* new PassChangeRefused({ reason: "holder-unavailable" });
    const customerId = yield* resolvePassHolderCustomer({
      accountId: holderAccountId,
      newLoginEmail,
      email,
      recipientName,
    });

    const zero = currencyCZK(0);
    const quote = {
      product:
        "kind" in selection
          ? selection
          : { kind: "unlimited" as const, tier: selection.tier },
      discountableSubtotal: zero,
      discounts: [],
      totalDiscount: zero,
      discountedSubtotal: zero,
    };
    if (!("kind" in selection)) {
      return yield* withUnlimitedPassCapacity(
        {
          selection,
          startDate: Temporal.PlainDate.from(selection.startDate),
        },
        (plan) =>
          transaction(
            Effect.gen(function* () {
              const change = yield* admitNewHolder(input.change, newLoginEmail);
              yield* recordUnlimitedPassOrder({
                orderId: input.passId,
                buyer: { accountId: actor.accountId, customerId },
                holder: { accountId: change.holderAccountId, customerId },
                createdAt: now,
                complimentary: true,
                locale,
                quote,
                selection,
                days: plan.days.map(({ serviceDate, tableId }) => ({
                  serviceDate: plainDateStringSchema.make(
                    serviceDate.toString()
                  ),
                  tableId,
                })),
              });
              return yield* insertPassChange(
                { ...input, change },
                actor,
                now,
                "pending"
              );
            })
          ).pipe(WorkspaceLockSections.passPurchaseFulfillment(input.passId))
      );
    }

    return yield* transaction(
      Effect.gen(function* () {
        const { db } = yield* WorkspaceTransaction;
        const change = yield* admitNewHolder(input.change, newLoginEmail);
        yield* db.insert(orders).values({
          id: input.passId,
          kind: "pass-purchase",
          dotyposCustomerId: customerId,
          paymentState: "complimentary",
          fulfillmentState: "fulfilled",
          fulfilledAt: now,
        });
        const [purchase] = yield* db
          .insert(passPurchases)
          .values({
            id: input.passId,
            buyerAccountId: actor.accountId,
            holderAccountId: change.holderAccountId,
            product: "entry-pack",
            tier: selection.tier,
            entryCount: selection.size,
            status: "active",
            giftIssuedAt:
              actor.accountId === change.holderAccountId ? null : now,
            ...getEntryPackValidity(now, selection.size),
            quote: yield* Schema.encodeEffect(passPurchaseQuoteCodec)(quote),
            locale,
            createdAt: now,
          })
          .returning();
        if (!purchase)
          return yield* new PassChangeRefused({ reason: "changed" });
        yield* queueInitialEntryPackGift(purchase, now);
        return yield* insertPassChange(
          { ...input, change },
          actor,
          now,
          "completed"
        );
      })
    ).pipe(WorkspaceLockSections.passPurchaseFulfillment(input.passId));
  }).pipe(WorkspaceLockSections.unlimitedPassRecovery(input.passId));
});
