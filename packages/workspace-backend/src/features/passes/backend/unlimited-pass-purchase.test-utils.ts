import {
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import { Effect, Layer, Schema } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import type { DatabasePool } from "../../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../../account/backend/customer-authentication.service";
import { DiscountService } from "../../discounts/discount.service";
import { GoogleCalendarWorkspaceLimitationsService } from "../../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";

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
 * Discounts and the signed-in, linked buyer are fixtures. The caller adds the
 * release gate and payment services of its deployment.
 */
export function unlimitedPurchaseTestLayer({
  testDatabase,
  accountId,
  email,
  dotypos,
}: {
  readonly testDatabase: {
    readonly layer: Layer.Layer<WorkspaceDatabase>;
    readonly databasePool: DatabasePool;
  };
  readonly accountId: CustomerAccountId;
  readonly email: string;
  readonly dotypos: typeof DotyposService.Service;
}) {
  const session = {
    displayName: null,
    accountCreatedAt: Temporal.Instant.from("2026-01-05T09:00:00Z"),
    accountUpdatedAt: Temporal.Instant.from("2026-01-05T09:00:00Z"),
    accountId,
    email,
    deletionRequested: false,
  };
  const advisoryLock = WorkspaceDatabaseAdvisoryLock.makeLayer(
    testDatabase.databasePool
  );
  return Layer.mergeAll(
    testDatabase.layer,
    Layer.succeed(DotyposService, dotypos),
    advisoryLock,
    WorkspaceReservationRepository.Default.pipe(
      Layer.provide(testDatabase.layer)
    ),
    Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
      listLimitations: () => Effect.succeed([]),
    }),
    Layer.mock(CurrentCustomerAccount, {
      requireActive: Effect.succeed(session),
      peek: Effect.succeed({
        kind: "linked" as const,
        session,
        reviewMarker: "absent" as const,
        account: { accountId, dotyposCustomerId: customerId },
        autoLinked: false,
      }),
    }),
    // Not shared: a test can run two buyers side by side.
    Layer.fresh(CustomerAccountSections.Default).pipe(
      Layer.provide([
        Layer.succeed(CustomerAuthentication, {
          currentUser: Effect.succeed(session),
        }),
        Layer.mock(CustomerAccountLinkRepository, {
          findActivityState: () =>
            Effect.succeed({
              kind: "active" as const,
              email,
              deletionRequestedAt: null,
            }),
        }),
        advisoryLock,
      ])
    ),
    Layer.mock(CustomerAccountContactService, {}),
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
