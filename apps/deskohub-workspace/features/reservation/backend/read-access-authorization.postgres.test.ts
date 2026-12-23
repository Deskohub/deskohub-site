import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { IgloohomeDeviceIdSchema } from "@deskohub/igloohome";
import { makeReservationAccessAuthorization } from "@deskohub/workspace-backend/features/reservation/backend/read-access-authorization";
import {
  issueReservationInvitationCookie,
  type ReservationInvitation,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-invitation-capability";
import { ReservationInviteeEmailKeys } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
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
import { CustomerDotyposAdapter } from "@/features/account/backend/customer-dotypos-adapter.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import {
  reservationInviteeIdSchema,
  reservationInviteeKeyIdSchema,
} from "@/features/reservation-invitees/reservation-invitee";
import { ReviewAccounts } from "@/features/review-accounts";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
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

    const authorize = (
      input: {
        readonly orderId: WorkspaceReservationId;
        readonly accessCookie?: string;
        readonly invitationCookie?: string;
      },
      reason: "unauthenticated" | "unavailable" = "unauthenticated"
    ) =>
      makeReservationAccessAuthorization.pipe(
        Effect.flatMap((forAccount) =>
          forAccount(Effect.fail(new CustomerAccountAccessError({ reason })))({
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
            Layer.mock(ReservationInviteeEmailKeys, {})
          )
        ),
        Effect.runPromise
      );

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
  }
);
