import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import { IgloohomeDeviceIdSchema } from "@deskohub/igloohome";
import { makeReservationAccessAuthorization } from "@deskohub/workspace-backend/features/reservation/backend/read-access-authorization";
import {
  issueReservationInvitationCookie,
  type ReservationInvitation,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-invitation-capability";
import { ReservationInviteeEmailKeys } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { capturedCloudLog } from "@deskohub/workspace-backend/shared/testing/cloud-log-fixtures";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import {
  reservationAccessGrants,
  reservationInvitees,
  workspaceReservations,
} from "@/db/schema";
import { CustomerAccountAccessError } from "@/features/account";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import {
  makeCustomerAccountSections,
  sectionAccountEmail,
  sectionAccountId,
} from "@/features/account/backend/customer-account-sections.test-utils";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { CustomerDotyposAdapter } from "@/features/account/backend/customer-dotypos-adapter.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import {
  reservationInviteeIdSchema,
  reservationInviteeKeyIdSchema,
} from "@/features/reservation-invitees/reservation-invitee";
import { ReviewAccounts } from "@/features/review-accounts";
import { NoReviewAccounts } from "@/features/review-accounts/backend/review-accounts.repository.mock";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  createWorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  createReservationAccessCookieCapability,
  sealReservationAccessCookie,
} from "./reservation-access-cookie";

const testDatabase = await connectWorkspacePostgresTestDatabase();
const daysAgo = (days: number) =>
  Temporal.Now.instant().subtract({ hours: days * 24 });

describe.skipIf(!testDatabase)(
  "makeReservationAccessAuthorization on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const reservationIds: WorkspaceReservationId[] = [];
    const log = capturedCloudLog();

    afterAll(async () => {
      for (const id of reservationIds) {
        await Effect.runPromise(
          Effect.all([
            db
              .delete(reservationAccessGrants)
              .where(eq(reservationAccessGrants.workspaceReservationId, id)),
            db
              .delete(reservationInvitees)
              .where(eq(reservationInvitees.workspaceReservationId, id)),
          ]).pipe(
            Effect.andThen(
              db
                .delete(workspaceReservations)
                .where(eq(workspaceReservations.id, id))
            )
          )
        );
      }
    });

    /** A booking whose access ends in `endsInHours`, with one guest. */
    const insertBooking = async (endsInHours: number) => {
      const { id } = await Effect.runPromise(
        workspaceFixtures(db).reservation({
          stage: { reservation: "confirmed", payment: "paid" },
        })
      );
      reservationIds.push(id);
      const accessEndsAt = Temporal.Now.instant().add({ hours: endsInHours });
      const accessStartsAt = accessEndsAt.subtract({ hours: 4 });
      const [invitee] = await Effect.runPromise(
        db
          .insert(reservationAccessGrants)
          .values({
            state: "pending",
            workspaceReservationId: id,
            deviceId: IgloohomeDeviceIdSchema.make("synthetic-keypad"),
            scheduledAccessStartsAt: accessStartsAt,
            accessStartsAt,
            accessEndsAt,
          })
          .pipe(
            Effect.andThen(
              db
                .insert(reservationInvitees)
                .values({
                  workspaceReservationId: id,
                  position: 0,
                  keyId: reservationInviteeKeyIdSchema.make("test-key"),
                  encryptedEmail: Buffer.from("synthetic-ciphertext"),
                  emailLookupKey: "synthetic-digest",
                  retainUntil: accessEndsAt,
                })
                .returning({ id: reservationInvitees.id })
            )
          )
      );
      if (!invitee) throw new Error("Expected an invitee");
      return {
        orderId: id,
        inviteeId: reservationInviteeIdSchema.make(invitee.id),
      };
    };

    type AccountFailure = "unauthenticated" | "unavailable";
    /** The account's nth read fails for the nth reason, the last repeating. */
    const authorize = (
      input: {
        readonly orderId: WorkspaceReservationId;
        readonly accessCookie?: string;
        readonly invitationCookie?: string;
      },
      ...reasons: readonly AccountFailure[]
    ) => {
      let reads = 0;
      const readAccount = Effect.suspend(() => {
        const reason = reasons[reads] ?? reasons.at(-1) ?? "unauthenticated";
        reads += 1;
        return Effect.fail(new CustomerAccountAccessError({ reason }));
      });
      return makeReservationAccessAuthorization.pipe(
        Effect.flatMap((forAccount) =>
          forAccount(readAccount)({
            ...input,
            locale: "en-US",
          })
        ),
        Effect.result,
        Effect.provide(
          Layer.mergeAll(
            testDatabase.layer,
            Layer.mock(CustomerAccountLinkRepository, {}),
            Layer.mock(CustomerAccountSections, {}),
            Layer.mock(CustomerDotyposAdapter, {}),
            Layer.mock(ReviewAccounts, {}),
            Layer.mock(ReservationInviteeEmailKeys, {}),
            log.layer
          )
        ),
        Effect.runPromise
      );
    };

    const accessCookieOf = (
      orderId: WorkspaceReservationId,
      openedAt: Temporal.Instant
    ) => {
      const options = { now: () => openedAt.epochMilliseconds };
      return createReservationAccessCookieCapability(
        { orderId, locale: "en-US" },
        options
      ).pipe(
        Effect.flatMap((capability) =>
          sealReservationAccessCookie({ orderId, capability }, options)
        ),
        Effect.runPromise
      );
    };
    const invitationCookieOf = async (
      invitation: Omit<ReservationInvitation, "locale">,
      openedAt: Temporal.Instant
    ) =>
      (
        await Effect.runPromise(
          issueReservationInvitationCookie(
            { ...invitation, locale: "en-US" },
            { now: () => openedAt.epochMilliseconds }
          )
        )
      ).value;

    test("lets a link opened days ago in while the booking runs, not after", async () => {
      for (const [endsInHours, isLetIn] of [
        [2, true],
        [-2, false],
      ] as const) {
        const { orderId, inviteeId } = await insertBooking(endsInHours);
        const accessCookie = await accessCookieOf(orderId, daysAgo(3));
        const invitationCookie = await invitationCookieOf(
          { orderId, inviteeId },
          daysAgo(3)
        );

        expect(await authorize({ orderId, accessCookie })).toMatchObject({
          success: isLetIn ? Option.some("customer") : Option.none(),
        });
        expect(await authorize({ orderId, invitationCookie })).toMatchObject({
          success: isLetIn ? Option.some("invitee") : Option.none(),
        });
      }
    });

    test("stops letting a removed guest in at once", async () => {
      const { orderId, inviteeId } = await insertBooking(2);
      const invitationCookie = await invitationCookieOf(
        { orderId, inviteeId },
        daysAgo(0)
      );
      await Effect.runPromise(
        db
          .delete(reservationInvitees)
          .where(eq(reservationInvitees.workspaceReservationId, orderId))
      );

      expect(await authorize({ orderId, invitationCookie })).toMatchObject({
        success: Option.none(),
      });
    });

    test("reports an account it could not read instead of refusing", async () => {
      const { orderId } = await insertBooking(2);

      expect((await authorize({ orderId }, "unavailable"))._tag).toBe(
        "Failure"
      );
    });

    test("logs an account it could only not read the second time", async () => {
      const { orderId } = await insertBooking(2);
      const logged = async (...reasons: readonly AccountFailure[]) => {
        log.lines.length = 0;
        const result = await authorize({ orderId }, ...reasons);
        return { answer: result._tag, lines: log.lines.length };
      };

      expect(await logged("unauthenticated", "unavailable")).toEqual({
        answer: "Success",
        lines: 1,
      });
      expect(await logged("unauthenticated")).toEqual({
        answer: "Success",
        lines: 0,
      });
      // The caller logs the failure this one answers with.
      expect(await logged("unavailable")).toEqual({
        answer: "Failure",
        lines: 0,
      });
    });
  }
);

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
