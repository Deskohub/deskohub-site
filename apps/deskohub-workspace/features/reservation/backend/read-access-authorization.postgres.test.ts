import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import { makeReservationAccessAuthorization } from "@deskohub/workspace-backend/features/reservation/backend/read-access-authorization";
import { Effect, Layer, Option } from "effect";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import {
  makeCustomerAccountSections,
  sectionAccountEmail,
  sectionAccountId,
} from "@/features/account/backend/customer-account-sections.test-utils";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { CustomerDotyposAdapter } from "@/features/account/backend/customer-dotypos-adapter.service";
import { ReservationInviteeEmailKeys } from "@/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { NoReviewAccounts } from "@/features/review-accounts/backend/review-accounts.repository.mock";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const suiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "read_access_authorization"
);

describe.skipIf(!suiteDatabase)(
  "reservation access on disposable Postgres",
  () => {
    if (!suiteDatabase) return;
    afterAll(() => suiteDatabase.close());

    /** Opens a customer's own reservation as their signed-in account. */
    const openOwnReservation = async (
      customerId: DotyposCustomerId,
      link: DotyposCustomerId | null
    ) => {
      const { id: orderId } = await Effect.runPromise(
        workspaceFixtures(suiteDatabase.db).reservation({
          stage: { reservation: "confirmed", payment: "paid" },
          customer: customerId,
        })
      );
      const customerEmailLock = { held: false };
      const lookupsUnderLock: boolean[] = [];
      const viewer = await Effect.runPromise(
        Effect.gen(function* () {
          const authorize = yield* makeReservationAccessAuthorization;
          return yield* authorize(
            Effect.succeed({
              accountId: sectionAccountId,
              email: sectionAccountEmail,
              deletionRequested: false,
              ...testSessionProfile,
            })
          )({ orderId, locale: "en-US" });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              suiteDatabase.layer,
              NoReviewAccounts,
              makeCustomerAccountSections({
                session: {},
                customerEmailLockProbe: customerEmailLock,
              }).layer,
              Layer.mock(CustomerAccountLinkRepository, {
                findActivityState: () =>
                  Effect.succeed({
                    kind: "active",
                    email: sectionAccountEmail,
                    deletionRequestedAt: null,
                  }),
                find: () => Effect.succeed(link),
                pending: () => Effect.succeed(null),
                claim: () =>
                  Effect.succeed({ kind: "linked", customerId, created: true }),
              }),
              Layer.mock(CustomerDotyposAdapter, {
                classifyExactEmailCustomers: () =>
                  Effect.sync(() => {
                    lookupsUnderLock.push(customerEmailLock.held);
                    return { kind: "matched", state: "active", customerId };
                  }),
              }),
              Layer.mock(ReservationInviteeEmailKeys, {})
            )
          )
        )
      );
      return { viewer, lookupsUnderLock };
    };

    test("links an unlinked customer under their email's customer lock", async () => {
      expect(
        await openOwnReservation(syntheticDotyposCustomerId(), null)
      ).toEqual({ viewer: Option.some("customer"), lookupsUnderLock: [true] });
    });

    test("recognizes a linked customer without looking them up", async () => {
      const customerId = syntheticDotyposCustomerId();
      expect(await openOwnReservation(customerId, customerId)).toEqual({
        viewer: Option.some("customer"),
        lookupsUnderLock: [],
      });
    });
  }
);
