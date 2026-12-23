import {
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  holdCustomerAccountAndPassPurchase,
  WorkspaceLockSections,
} from "@/db/workspace-locks";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account/backend/customer-account-sections";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { DiscountService } from "@/features/discounts/discount.service";
import { currencyCZK } from "@/shared/money/currencies";
import type { requireTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { passCheckoutTestServices } from "./pass-checkout.test-utils";

const customerId = DotyposCustomerIdSchema.make("123");

/** Dotypos with reserved desks of one seat each. */
export const makeUnlimitedDraftProvider = (
  deskIds: readonly string[] = ["42"]
) =>
  makeInMemoryDotypos({
    tables: deskIds.map((id) =>
      Schema.decodeUnknownSync(DotyposTableSchema)({
        id,
        _cloudId: "1",
        display: true,
        enabled: true,
        name: "Synthetic reserved desk",
        seats: "1",
        tags: ["cowork:reserved-desk"],
      })
    ),
  });

/**
 * What an Unlimited purchase needs, over a real database with its real locks.
 * Discounts and the signed-in, linked buyer are fixtures.
 */
export function unlimitedPurchaseTestLayer({
  testDatabase,
  accountId,
  email,
  dotypos,
}: {
  readonly testDatabase: ReturnType<typeof requireTestDatabase>;
  readonly accountId: CustomerAccountId;
  readonly email: string;
  readonly dotypos: typeof DotyposService.Service;
}) {
  const session = {
    ...testSessionProfile,
    accountId,
    email,
    deletionRequested: false,
  };
  return Layer.mergeAll(
    testDatabase.layer,
    Layer.succeed(DotyposService, dotypos),
    WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
    WorkspaceReservationRepository.Default.pipe(
      Layer.provide(testDatabase.layer)
    ),
    Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
      listLimitations: () => Effect.succeed([]),
    }),
    Layer.mock(CurrentCustomerAccount, {
      requireActive: Effect.succeed(session),
      peek: Effect.succeed({
        kind: "linked",
        session,
        account: { accountId, dotyposCustomerId: customerId },
        autoLinked: false,
      }),
    }),
    Layer.mock(CustomerAccountSections, {
      withActiveAccount: (buyer, operation, options) => {
        const hold = options?.passPurchaseOrderId
          ? holdCustomerAccountAndPassPurchase(
              buyer,
              options.passPurchaseOrderId
            )
          : WorkspaceLockSections.customerAccount(buyer);
        return hold(
          Effect.provideService(operation, HeldCustomerAccount, {
            accountId: buyer,
            email,
          })
        );
      },
    }),
    Layer.mock(CustomerAccountContactService, {}),
    passCheckoutTestServices(Effect.succeed(true)),
    Layer.mock(DiscountService, {
      quote: ({ product, discountableSubtotal }) =>
        Effect.succeed({
          product,
          discountableSubtotal,
          discountedSubtotal: discountableSubtotal,
          totalDiscount: currencyCZK(0),
          discounts: [],
        }),
    })
  );
}
