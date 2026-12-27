import "@/shared/polyfills/temporal";

import { describe, expect, mock, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { ReviewSandboxHistory } from "@deskohub/workspace-backend/features/account/backend/customer-reservation-history.service";
import { Effect, Layer, Result, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationRecords } from "@/features/reservation/backend/reservation-records";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { ReviewAccountsMock } from "@/features/review-accounts/backend/review-accounts.repository.mock";
import { makeTestDatabaseClient } from "@/shared/testing/workspace-recording-database.test-utils";
import {
  type CustomerReservationHistory,
  updateCustomerProfileSchema,
} from "../contracts";
import {
  type CustomerAccountAccessError,
  customerAccountIdSchema,
} from "../customer-account";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountContactService } from "./customer-account-contact.service";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { CustomerAccountSections } from "./customer-account-sections";
import { makeCustomerAccountSections } from "./customer-account-sections.test-utils";
import { CustomerAuthentication } from "./customer-authentication.service";
import { testSessionProfile } from "./customer-authentication.test-utils";
import { CustomerDotyposAdapter } from "./customer-dotypos-adapter.service";
import { CustomerProfileService } from "./customer-profile.service";
import { CustomerReservationHistoryService } from "./customer-reservation-history.service";
import { resolveHeldCustomerAccountLink } from "./held-customer-account-link";
import { ReservationAuthorDirectory } from "./reservation-author-directory.service";

const accountId = customerAccountIdSchema.make("review-account");
const email = reservationCustomerEmailSchema.make(testEmailAddress("reviewer"));

const reviewAccounts = (review: boolean) =>
  ReviewAccountsMock({ isReviewAccount: () => Effect.succeed(review) });

const activeLinks = Layer.mock(CustomerAccountLinkRepository, {
  find: () => Effect.succeed(null),
  findActivityState: () =>
    Effect.succeed({
      kind: "active",
      email,
      deletionRequestedAt: null,
    } as const),
});

// The real section over an in-memory lock, holding the review account.
const heldSections = () =>
  makeCustomerAccountSections({ session: { accountId } }).layer;

// Every Dotypos customer call dies, so reaching Dotypos fails the test.
const unreachableDotypos = Layer.mock(CustomerDotyposAdapter, {});

const expectReviewRefusal = (
  outcome: Result.Result<unknown, CustomerAccountAccessError>
) => {
  expect(Result.isFailure(outcome)).toBe(true);
  if (Result.isSuccess(outcome)) return;
  expect(outcome.failure.reason).toBe("unavailable");
  expect(outcome.failure.cause?.code).toBe("account.review");
};

describe("a review account's Dotypos link", () => {
  test("is never resolved, and held resolution never looks the email up", async () => {
    const calls: string[] = [];
    const steps = {
      findLink: () => Effect.succeed(null),
      isReviewAccount: () => Effect.succeed(true),
      classify: () => {
        calls.push("classify");
        return Effect.succeed({ kind: "not-found" } as const);
      },
      pending: () => Effect.succeed(null),
      reserve: () => Effect.succeed(true),
      hasPendingProvisioning: () => Effect.succeed(false),
      claimLink: () => Effect.die("claim must not be called"),
      reactivate: () => Effect.die("reactivate must not be called"),
      settlePending: () => Effect.die("settlePending must not be called"),
      cancelPending: () => Effect.die("cancelPending must not be called"),
      withCustomerEmail: () => Effect.die("no customer lock is needed"),
    };
    const { withActiveAccount } = Effect.runSync(
      Effect.service(CustomerAccountSections).pipe(
        Effect.provide(heldSections())
      )
    );

    const outcome = await withActiveAccount(
      accountId,
      resolveHeldCustomerAccountLink(steps),
      { recheck: "session" }
    ).pipe(Effect.result, Effect.runPromise);

    expectReviewRefusal(outcome);
    expect(calls).toEqual([]);
  });

  test("is never created by completing a profile", async () => {
    const outcome = await CustomerProfileService.pipe(
      Effect.flatMap((profiles) =>
        profiles.create(
          accountId,
          Schema.decodeSync(updateCustomerProfileSchema("en-US"))({
            firstName: "App",
            lastName: "Review",
            phone: "+44 20 7946 0123",
          })
        )
      ),
      Effect.provide(
        CustomerProfileService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              activeLinks,
              heldSections(),
              unreachableDotypos,
              reviewAccounts(true)
            )
          )
        )
      ),
      Effect.result,
      Effect.runPromise
    );

    expectReviewRefusal(outcome);
  });
});

describe("a review account's booking contact", () => {
  const current = (review: boolean) =>
    CustomerAccountContactService.pipe(
      Effect.flatMap((contacts) => contacts.current),
      Effect.provide(
        CustomerAccountContactService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              // The real standing over the review marker; it never enters
              // the account section or reaches Dotypos.
              CurrentCustomerAccount.Default.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(CustomerAuthentication, {
                      currentUser: Effect.succeed({
                        accountId,
                        email,
                        deletionRequested: false,
                        ...testSessionProfile,
                      }),
                    }),
                    activeLinks,
                    Layer.mock(CustomerAccountSections, {}),
                    unreachableDotypos,
                    reviewAccounts(review)
                  )
                )
              ),
              Layer.mock(CustomerProfileService, {})
            )
          )
        )
      ),
      Effect.runPromise
    );

  test("is synthetic, on the account's own login email", async () => {
    const contact = await current(true);

    expect(contact).toMatchObject({ accountId, email });
    expect(contact?.name).toBeTruthy();
    expect(contact?.phone).toBeTruthy();
  });

  test("stays absent for an ordinary account without a profile", async () => {
    expect(await current(false)).toBeNull();
  });
});

describe("a review account's reservation history", () => {
  test("comes from its sandbox without reading the reservation ledger or Dotypos", async () => {
    const sandboxHistory: CustomerReservationHistory = {
      kind: "available",
      groups: { current: [], past: [], unavailable: [] },
    };
    const history = mock(() => Effect.succeed(sandboxHistory));

    const loaded = await CustomerReservationHistoryService.pipe(
      Effect.flatMap((service) => service.load({ accountId })),
      Effect.provide(
        CustomerReservationHistoryService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              // A database query would throw on this client.
              Layer.effect(
                WorkspaceDatabase,
                makeTestDatabaseClient(
                  Effect.die(
                    new Error("Review history must not query the database")
                  )
                ).pipe(Effect.map(WorkspaceDatabase.make))
              ),
              Layer.mock(DotyposService, {}),
              Layer.mock(ReservationRecords, {}),
              activeLinks,
              Layer.mock(ReservationAuthorDirectory, {}),
              reviewAccounts(true),
              Layer.succeed(ReviewSandboxHistory, { history })
            )
          )
        )
      ),
      Effect.runPromise
    );

    // The sandbox's history, its entries named as every history's are.
    expect(loaded).toEqual(sandboxHistory);
    expect(history).toHaveBeenCalledWith(accountId);
  });
});
