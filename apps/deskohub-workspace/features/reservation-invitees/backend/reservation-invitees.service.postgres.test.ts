import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { EmailServiceError } from "@deskohub/email/backend/service";
import { IgloohomeDeviceIdSchema } from "@deskohub/igloohome";
import { testEmailAddress } from "@deskohub/test-email";
import { prepareReservationWithdrawal } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { ReservationInviteeRetention } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-retention.service";
import type { StoredTableReservationDetails } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { NodeCrypto } from "@effect/platform-node";
import { eq } from "drizzle-orm";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
} from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "@/db/database.service";
import { toStoredInstant } from "@/db/instant";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  reservationInviteeNotices,
  reservationInvitees,
  workspaceReservations,
} from "@/db/schema";
import { testCustomerSession } from "@/features/account/backend/account-operations.test-utils";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "@/features/account/backend/customer-dotypos-adapter.service";
import { CustomerInvitedReservationsService } from "@/features/customer-api/customer-invited-reservations.service";
import { ReservationAccessService } from "@/features/reservation/backend/reservation-access.service";
import { makeTestReservationAuditAttempt } from "@/features/reservation/backend/reservation-audit.test-utils";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import { ReservationRecords } from "@/features/reservation/backend/reservation-records";
import { StoredReservationDetails } from "@/features/reservation/backend/stored-reservation-details.server";
import {
  type WorkspaceReservationDetails,
  WorkspaceReservationService,
} from "@/features/reservation/backend/workspace-reservation.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import {
  InviteeEmail,
  type ValidReservationPeople,
} from "@/features/reservation-invitees/reservation-people";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { insertContractWithdrawal } from "@/shared/testing/contract-withdrawal-row.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { syntheticSealedStateKeyRing } from "@/shared/testing/sealed-state-keys.test-utils";
import { captureDatabaseQueryLogsWithExit } from "@/shared/testing/workspace-database-query-log.test-utils";
import {
  fixtureReservationAuthorId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  holdPostgresTransaction,
  waitForAdvisoryLockWaiter,
  waitForPostgresLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { atInstant } from "@/shared/testing/workspace-test-clock.test-utils";
import { addAuthorizedReservationInvitees } from "./add-reservation-invitees";
import { resendAuthorizedReservationInvitation } from "./resend-reservation-invitation";
import { ReservationInvitations } from "./reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "./reservation-invitee-email-keys.service";
import {
  ReservationInviteeNoticeTransport,
  resendNoticeReplayMinutes,
} from "./reservation-invitee-notice-transport";
import { ReservationInviteeNoticeWorker } from "./reservation-invitee-notice-worker";
import {
  getBookedPeopleQuery,
  ReservationInvitees,
  recordReservationInvitees,
  sealReservationPeople,
} from "./reservation-invitees.service";

/** What the simulated providers do with the next delivery attempt. */
type SimulatedDelivery = {
  outage: boolean;
  loseProcessBeforeDispatch: boolean;
  loseProcessAfterAcceptance: boolean;
  bookerName: string;
  simulateExpiredProviderKey: boolean;
  providerStatus: WorkspaceReservationDetails["providerStatus"];
};

const testDatabase = await connectWorkspacePostgresTestDatabase();

const ringOld = syntheticSealedStateKeyRing(["invitee-old", 7]);
const ringRotated = syntheticSealedStateKeyRing(
  ["invitee-new", 9],
  ["invitee-old", 7]
);

const invitee = (localPart: string) =>
  InviteeEmail.make(testEmailAddress(`invitee-${localPart}`));

describe.skipIf(!testDatabase)("ReservationInvitees on Postgres", () => {
  if (!testDatabase) return;
  const reservationIds: WorkspaceReservationId[] = [];
  const fixtures = workspaceFixtures(testDatabase.db);

  afterEach(async () => {
    await testDatabase.pool.query(
      "delete from reservation_access_grants where workspace_reservation_id = any($1)",
      [reservationIds]
    );
    await testDatabase.pool.query(
      "delete from workspace_reservations where id = any($1)",
      [reservationIds]
    );
    reservationIds.length = 0;
  });

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ReservationInvitees | ReservationInviteeEmailKeys | WorkspaceDatabase
    >,
    ring = ringOld
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          ReservationInvitees.OverDatabaseAndKeys.pipe(
            Layer.provideMerge(ReservationInviteeEmailKeys.OverSealedStateKeys),
            Layer.provide(SealedStateKeys.fromConfiguration(ring)),
            Layer.provideMerge(testDatabase.layer)
          )
        )
      )
    );

  const insertReservation = async (
    stage: Parameters<typeof fixtures.reservation>[0]["stage"] = {
      reservation: "confirmed",
      payment: "paid",
    }
  ) => {
    const { id } = await Effect.runPromise(fixtures.reservation({ stage }));
    reservationIds.push(id);
    return id;
  };

  const record = (
    reservationId: WorkspaceReservationId,
    people: ValidReservationPeople,
    options: {
      readonly accessEndsAt?: Temporal.Instant;
      readonly ring?: string;
    } = {}
  ) =>
    run(
      Effect.gen(function* () {
        const sealed = yield* sealReservationPeople(
          people,
          options.accessEndsAt ?? Temporal.Instant.from("2030-03-05T23:00:00Z")
        );
        const { transaction } = yield* WorkspaceDatabase;
        yield* transaction(recordReservationInvitees(reservationId, sealed));
      }),
      options.ring
    );

  test("stores invitees encrypted and lists them in order", async () => {
    const reservationId = await insertReservation();
    const people = {
      contactAttends: true,
      invitees: [invitee("list-b"), invitee("list-a")],
    };
    await record(reservationId, people);

    const [raw] = await Effect.runPromise(
      testDatabase.db
        .select({
          encryptedEmail: reservationInvitees.encryptedEmail,
          emailLookupKey: reservationInvitees.emailLookupKey,
        })
        .from(reservationInvitees)
        .where(eq(reservationInvitees.workspaceReservationId, reservationId))
        .limit(1)
    );
    expect(Buffer.from(raw?.encryptedEmail ?? []).toString()).not.toContain(
      "invitee-list"
    );
    expect(raw?.emailLookupKey).not.toContain("invitee-list");

    const listed = await run(
      ReservationInvitees.use((invitees) =>
        invitees.listForReservation(reservationId)
      )
    );
    expect(listed.map(({ email, position }) => ({ email, position }))).toEqual([
      { email: people.invitees[0] ?? null, position: 0 },
      { email: people.invitees[1] ?? null, position: 1 },
    ]);
  });

  test("finds an invitee's reservations by verified email under every configured key", async () => {
    const reservationId = await insertReservation();
    const email = invitee("rotated");
    await record(reservationId, { contactAttends: false, invitees: [email] });

    const account = await Effect.runPromise(fixtures.customerAccount());
    const found = await run(
      ReservationInvitees.use((invitees) =>
        invitees.findInvitedReservations({
          accountId: account,
          email: ` ${email.toUpperCase()} `,
        })
      ),
      ringRotated
    );
    expect(found).toContain(reservationId);

    const listed = await run(
      ReservationInvitees.use((invitees) =>
        invitees.listForReservation(reservationId)
      ),
      ringRotated
    );
    expect(listed[0]?.email).toBe(email);
  });

  test("fails to open an address whose key is no longer configured", async () => {
    const reservationId = await insertReservation();
    await record(reservationId, {
      contactAttends: false,
      invitees: [invitee("retired")],
    });

    const opened = await run(
      ReservationInvitees.use((invitees) =>
        invitees.listForReservation(reservationId)
      ).pipe(Effect.flip),
      syntheticSealedStateKeyRing(["invitee-new", 9])
    );
    expect(opened.operation).toBe("key");
  });

  test("lists rows due after retention, honouring a later access end", async () => {
    const accessEndsAt = Temporal.Instant.from("2030-03-05T23:00:00Z");
    const due = await insertReservation();
    await record(
      due,
      { contactAttends: true, invitees: [invitee("due")] },
      {
        accessEndsAt,
      }
    );
    const rescheduled = await insertReservation();
    await record(
      rescheduled,
      { contactAttends: true, invitees: [invitee("rescheduled")] },
      { accessEndsAt }
    );
    await Effect.runPromise(
      ReservationAccessRepository.use((repository) =>
        repository.ensure({
          reservationId: rescheduled,
          deviceId: IgloohomeDeviceIdSchema.make("synthetic-keypad"),
          accessStartsAt: Temporal.Instant.from("2030-03-10T08:00:00Z"),
          accessEndsAt: Temporal.Instant.from("2030-03-10T23:00:00Z"),
          replacingIssued: null,
        })
      ).pipe(
        Effect.provide(ReservationAccessRepository.Default),
        Effect.provide(NodeCrypto.layer),
        Effect.provide(testDatabase.layer)
      )
    );
    const abandoned = await insertReservation({ reservation: "hold_expired" });
    await record(abandoned, {
      contactAttends: false,
      invitees: [invitee("abandoned")],
    });

    const retryable = await insertReservation({
      reservation: "hold_expired",
      payment: "failed",
    });
    await record(
      retryable,
      { contactAttends: false, invitees: [invitee("retryable")] },
      { accessEndsAt: Temporal.Instant.from("2030-04-20T22:00:00Z") }
    );

    const rejected = await insertReservation({ reservation: "draft" });
    await record(
      rejected,
      { contactAttends: false, invitees: [invitee("rejected")] },
      { accessEndsAt }
    );
    await run(
      WorkspaceReservationRepository.use((repository) =>
        Effect.gen(function* () {
          const claimedAt = requireValue(
            yield* repository.claimHoldCreation(rejected)
          );
          yield* repository.releaseHoldCreation({ id: rejected, claimedAt });
          expect((yield* repository.findById(rejected))?.reservationState).toBe(
            "draft"
          );
        })
      ).pipe(Effect.provide(WorkspaceReservationRepository.Default))
    );
    const recentDraft = await insertReservation({ reservation: "draft" });
    await record(
      recentDraft,
      { contactAttends: false, invitees: [invitee("recent-draft")] },
      {
        accessEndsAt: Temporal.Instant.from("2030-04-20T22:00:00Z"),
      }
    );

    const listed = await run(
      ReservationInvitees.use((invitees) =>
        invitees.listDue({
          now: Temporal.Instant.from("2030-04-06T00:00:00Z"),
          limit: 1000,
        })
      )
    );
    const byReservation = (id: WorkspaceReservationId) =>
      listed.filter((row) => row.reservationId === id);

    expect(byReservation(due)).toEqual([
      expect.objectContaining({ paid: true }),
    ]);
    expect(byReservation(rescheduled)).toEqual([]);
    expect(byReservation(retryable)).toEqual([]);
    expect(byReservation(recentDraft)).toEqual([]);
    expect(byReservation(rejected)).toEqual([
      expect.objectContaining({ paid: false }),
    ]);
    expect(byReservation(abandoned)).toEqual([
      expect.objectContaining({ paid: false }),
    ]);
  });

  test("records each initial guest notice with the paid confirmation", async () => {
    const id = await insertReservation({
      reservation: "held",
      payment: "paid",
      fulfillment: "processing",
    });
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({
          reservationContactAttends: false,
          reservationDetails: { kind: "office", seats: 2, dayCount: 1 },
        })
        .where(eq(workspaceReservations.id, id))
    );
    await record(id, {
      contactAttends: false,
      invitees: [invitee("transition-a"), invitee("transition-b")],
    });
    await run(
      WorkspaceReservationRepository.use((repository) =>
        repository.markReservationConfirmed({
          id,
          confirmedAt: Temporal.Instant.from("2029-12-01T12:00:00Z"),
        })
      ).pipe(Effect.provide(WorkspaceReservationRepository.Default))
    );
    const rows = await testDatabase.pool.query<{ kind: string }>(
      "select n.kind from reservation_invitee_notices n join reservation_invitees i on i.id = n.invitee_id where i.workspace_reservation_id = $1",
      [id]
    );
    expect(rows.rows).toEqual([{ kind: "invitation" }, { kind: "invitation" }]);
  });

  test("a staff cancellation and restoration update a guest who may have heard of the booking and invite one who hasn't", async () => {
    const id = await insertReservation();
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({
          reservationContactAttends: false,
          reservationDetails: { kind: "office", seats: 2, dayCount: 1 },
        })
        .where(eq(workspaceReservations.id, id))
    );
    await record(id, {
      contactAttends: false,
      invitees: [invitee("staff-told"), invitee("staff-untold")],
    });
    const [told, untold] = await run(
      Effect.flatMap(ReservationInvitees, (invites) =>
        invites.listForReservation(id)
      )
    );
    if (!told || !untold) throw new Error("expected two invitees");
    const invitedAt = Temporal.Now.instant().subtract({ hours: 1 });
    await Effect.runPromise(
      testDatabase.db.insert(reservationInviteeNotices).values([
        {
          inviteeId: told.id,
          kind: "invitation",
          occurredAt: invitedAt,
          requestStartedAt: invitedAt,
          requestFingerprint: "synthetic-fingerprint",
          settledAt: invitedAt,
        },
        { inviteeId: untold.id, kind: "invitation", occurredAt: invitedAt },
      ])
    );
    const cancelledAt = Temporal.Now.instant();
    const restoredAt = cancelledAt.add({ seconds: 1 });
    await run(
      Effect.gen(function* () {
        const reservations = yield* WorkspaceReservationRepository;
        const claimed = yield* reservations.claimRequestedCancellation({
          cause: "operator",
          id,
          staleCancellingBefore: cancelledAt.subtract({ hours: 1 }),
        });
        if (!claimed) throw new Error("expected a cancellation claim");
        yield* reservations.completeRequestedCancellation({
          id,
          cancelledAt,
          claimedAt: claimed.updatedAt,
          failureCode: null,
        });
        const { transaction } = yield* WorkspaceDatabase;
        const restored = yield* transaction(
          reservations.markAdministrationRestored({
            audit: makeTestReservationAuditAttempt(),
            id,
            cancelledAt,
            restoredAt,
            restorationEmailOwed: false,
          })
        );
        expect(restored?.reservation.reservationState).toBe("confirmed");
        expect(restored?.reservation.cancellationEmailSentAt).toBeNull();
      }).pipe(Effect.provide(WorkspaceReservationRepository.Default))
    );
    const rows = await testDatabase.pool.query<{
      position: number;
      kind: string;
      pending: boolean;
    }>(
      "select i.position, n.kind, n.settled_at is null as pending from reservation_invitee_notices n join reservation_invitees i on i.id = n.invitee_id where i.workspace_reservation_id = $1 order by i.position, n.occurred_at",
      [id]
    );
    expect(rows.rows).toEqual([
      { position: 0, kind: "invitation", pending: false },
      { position: 0, kind: "cancellation", pending: false },
      { position: 0, kind: "restoration", pending: true },
      { position: 1, kind: "invitation", pending: false },
      { position: 1, kind: "invitation", pending: true },
    ]);
  });

  const defaultTableDetails: StoredTableReservationDetails = {
    kind: "table",
    seats: 3,
    durationMinutes: 60,
  };

  const prepareGuestNotices = async ({
    ended = false,
    beforeBookingRead = () => Effect.void,
    teamTable = false,
    storedTableDetails = defaultTableDetails,
  } = {}) => {
    const start = toStoredInstant(Temporal.Now.instant());
    const tick = (minutes: number) => start.add({ minutes });
    const reservedUntil = ended ? tick(-5) : start.add({ hours: 72 });
    const id = await insertReservation({
      reservation: "held",
      payment: "paid",
      fulfillment: "processing",
    });
    const details = teamTable
      ? storedTableDetails
      : ({ kind: "office", seats: 1, dayCount: 1 } as const);
    const reservationDetails = await Effect.runPromise(
      StoredReservationDetails.encode(details)
    );
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({ reservationContactAttends: teamTable, reservationDetails })
        .where(eq(workspaceReservations.id, id))
    );
    const address = invitee("worker-recovery");
    await record(
      id,
      { contactAttends: teamTable, invitees: [address] },
      { accessEndsAt: reservedUntil }
    );
    const repository = <A, E>(
      action: (
        reservations: WorkspaceReservationRepository["Service"]
      ) => Effect.Effect<A, E, WorkspaceDatabase>
    ) =>
      run(
        Effect.flatMap(WorkspaceReservationRepository, action).pipe(
          Effect.provide(WorkspaceReservationRepository.Default)
        )
      );
    await repository((reservations) =>
      reservations.markReservationConfirmed({ id, confirmedAt: tick(0) })
    );
    const row = await repository((reservations) => reservations.findById(id));
    if (!row?.dotyposReservationId) throw new Error("expected office hold");
    const providerId = DotyposReservationIdSchema.make(
      row.dotyposReservationId
    );

    const [guest] = await run(
      Effect.flatMap(ReservationInvitees, (invites) =>
        invites.listForReservation(id)
      )
    );
    if (!guest) throw new Error("expected an invitee");
    const notices = () =>
      Effect.runPromise(
        testDatabase.db
          .select()
          .from(reservationInviteeNotices)
          .where(eq(reservationInviteeNotices.inviteeId, guest.id))
      );
    const acceptedCount = () =>
      run(
        Effect.flatMap(ReservationInvitees, (invites) =>
          invites.find(id, guest.id)
        )
      ).then((found) => Option.getOrThrow(found).invitationSendCount);

    const delivery: SimulatedDelivery = {
      outage: false,
      loseProcessBeforeDispatch: false,
      loseProcessAfterAcceptance: false,
      bookerName: "Alex",
      simulateExpiredProviderKey: false,
      providerStatus: "CONFIRMED",
    };
    const providerDelivery = new Map<string, string>();
    const attempts: Array<{ noticeId: string; kind: string; access?: string }> =
      [];
    const sent: string[] = [];
    const workspace = Layer.mock(WorkspaceReservationService, {
      getReservation: () =>
        Effect.suspend(beforeBookingRead).pipe(
          Effect.map(
            () =>
              ({
                id,
                dotyposCustomerId: row.dotyposCustomerId,
                authorAccountId: row.authorAccountId,
                dotyposReservationId: providerId,
                reservationDetails: details,
                locale: "en-US",
                customer: {
                  id: row.dotyposCustomerId,
                  _cloudId: "synthetic-cloud",
                  firstName: delivery.bookerName,
                  lastName: "Sample",
                  companyName: null,
                  email: teamTable ? testEmailAddress("table-booker") : null,
                  phone: null,
                  points: null,
                  flags: "0",
                  display: true,
                  deleted: false,
                },
                booking: {
                  id: providerId,
                  status: delivery.providerStatus,
                  startDate: reservedUntil.subtract({ hours: 24 }).toString(),
                  endDate: reservedUntil.toString(),
                  seats: teamTable ? "3" : "1",
                },
                reservedFrom: reservedUntil.subtract({ hours: 24 }),
                reservedUntil,
                providerStatus: delivery.providerStatus,
                seats: teamTable ? 3 : 1,
                placement: {},
              }) satisfies WorkspaceReservationDetails
          )
        ),
    });
    const locks = WorkspaceDatabaseAdvisoryLock.makeLayer(
      testDatabase.databasePool
    );
    const worker = ReservationInviteeNoticeWorker.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          locks,
          workspace,
          WorkspaceReservationRepository.Default,
          WithdrawalRepository.Default,
          SealedStateKeys.fromConfiguration(ringOld),
          Layer.mock(ReservationInvitations, {
            renderNotice: ({
              invitee: recipient,
              kind,
              noticeId,
              restoredAccess,
              reservation,
            }) =>
              Effect.suspend(() =>
                delivery.loseProcessBeforeDispatch
                  ? Effect.die("Synthetic process loss before dispatch")
                  : Effect.succeed({
                      idempotencyKey: noticeId,
                      from: { email: testEmailAddress("worker-sender") },
                      to: { email: recipient.email },
                      subject: kind,
                      text: JSON.stringify({
                        booker: reservation.customer.firstName,
                        access: restoredAccess,
                      }),
                      html: "<p>Synthetic invitation token</p>",
                    })
              ),
          }),
          Layer.mock(ReservationInviteeNoticeTransport, {
            prepare: (message) => {
              const identity = JSON.stringify(message);
              const { access } = JSON.parse(message.text ?? "{}");
              return {
                identity: Redacted.make(identity),
                replayWindowMinutes: resendNoticeReplayMinutes,
                send: Effect.gen(function* () {
                  const noticeId = message.idempotencyKey;
                  const kind = message.subject;
                  const [registered] = yield* testDatabase.db
                    .select()
                    .from(reservationInviteeNotices)
                    .where(eq(reservationInviteeNotices.id, noticeId))
                    .pipe(Effect.orDie);
                  expect(registered?.requestStartedAt).toBeInstanceOf(
                    Temporal.Instant
                  );
                  expect(registered?.requestFingerprint).toMatch(
                    /^[a-zA-Z0-9_-]{43}$/
                  );
                  attempts.push({ kind, noticeId, access });
                  if (delivery.outage)
                    return yield* new EmailServiceError(
                      "Synthetic definite provider refusal"
                    );
                  const prior = providerDelivery.get(noticeId);
                  if (
                    prior !== undefined &&
                    !delivery.simulateExpiredProviderKey
                  ) {
                    expect(identity).toBe(prior);
                    return;
                  }
                  providerDelivery.set(noticeId, identity);
                  sent.push(kind);
                  if (delivery.loseProcessAfterAcceptance) {
                    return yield* Effect.die(
                      "Synthetic process loss after provider acceptance"
                    );
                  }
                }),
              };
            },
          })
        )
      )
    );
    const drain = (at: Temporal.Instant) =>
      run(
        Effect.flatMap(ReservationInviteeNoticeWorker, (service) =>
          service.drain({ now: at, limit: 20 })
        ).pipe(Effect.provide(worker))
      );
    const resend = () =>
      run(
        resendAuthorizedReservationInvitation({
          orderId: id,
          inviteeId: guest.id,
          locale: "en-US",
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              worker,
              locks,
              workspace,
              WorkspaceReservationRepository.Default,
              WithdrawalRepository.Default,
              Layer.mock(ReservationAuthorizationService, {
                authorize: ({ orderId, permission }) =>
                  Effect.succeed(
                    orderId === id && permission === "resend-invitation"
                  ),
              })
            )
          )
        )
      );
    const addEffect = (emails: readonly string[], authorized = true) =>
      addAuthorizedReservationInvitees({
        orderId: id,
        locale: "en-US",
        emails,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            worker,
            locks,
            workspace,
            WorkspaceReservationRepository.Default,
            WithdrawalRepository.Default,
            Layer.mock(ReservationAuthorizationService, {
              authorize: ({ orderId, permission }) =>
                Effect.succeed(
                  authorized && orderId === id && permission === "add-invitees"
                ),
            })
          )
        ),
        Effect.result
      );
    const add = (emails: readonly string[], authorized = true) =>
      run(addEffect(emails, authorized));

    const cancelByStaff = (cancelledAt: Temporal.Instant) =>
      repository((reservations) =>
        Effect.gen(function* () {
          const claimed = yield* reservations.claimRequestedCancellation({
            cause: "operator",
            id,
            staleCancellingBefore: cancelledAt.subtract({ hours: 2 }),
          });
          if (!claimed) throw new Error("expected a cancellation claim");
          yield* reservations.completeRequestedCancellation({
            id,
            cancelledAt,
            claimedAt: claimed.updatedAt,
            failureCode: null,
          });
          delivery.providerStatus = "CANCELLED";
        })
      );
    const restoreByStaff = (
      cancelledAt: Temporal.Instant,
      restoredAt: Temporal.Instant
    ) =>
      repository((reservations) =>
        Effect.gen(function* () {
          const { transaction } = yield* WorkspaceDatabase;
          const restored = yield* transaction(
            reservations.markAdministrationRestored({
              audit: makeTestReservationAuditAttempt(),
              id,
              cancelledAt,
              restoredAt,
              restorationEmailOwed: false,
            })
          );
          expect(restored?.reservation.cancellationEmailSentAt).toBeNull();
          delivery.providerStatus = "CONFIRMED";
        })
      );

    return {
      id,
      guest,
      start,
      tick,
      repository,
      delivery,
      notices,
      acceptedCount,
      attempts,
      sent,
      drain,
      resend,
      add,
      addEffect,
      cancelByStaff,
      restoreByStaff,
    };
  };

  test.each([
    ["with matching stored seats", defaultTableDetails],
    ["without stored seats", { kind: "table" }],
    ["with fewer stored seats than booked seats", { kind: "table", seats: 2 }],
    ["with more stored seats than booked seats", { kind: "table", seats: 4 }],
  ] as const)(
    "concurrent Team Table invitee additions fill the last booked seat once and notify only the new guest %s",
    async (_scenario, storedTableDetails) => {
      const { id, add, repository, sent } = await prepareGuestNotices({
        teamTable: true,
        storedTableDetails,
      });
      const candidates = [invitee("last-seat-a"), invitee("last-seat-b")];
      const results = await Promise.all(
        candidates.map((email) => add([email]))
      );
      const admitted = results.flatMap((result, index) =>
        Result.isSuccess(result) ? [candidates[index]] : []
      );
      expect(admitted).toHaveLength(1);
      expect(results).toContainEqual(
        expect.objectContaining({ success: { added: 1 } })
      );
      expect(results).toContainEqual(
        expect.objectContaining({
          failure: expect.objectContaining({ refusal: { reason: "capacity" } }),
        })
      );
      const people = await run(
        Effect.flatMap(ReservationInvitees, (service) =>
          service.listForReservation(id)
        )
      );
      expect(people.map(({ email }) => email)).toEqual([
        invitee("worker-recovery"),
        ...admitted,
      ]);
      expect(
        people.map(({ invitationSendCount }) => invitationSendCount)
      ).toEqual([0, 1]);
      expect(sent).toEqual(["invitation"]);

      const stored = await repository((reservations) =>
        reservations.findById(id)
      );
      if (!stored) throw new Error("expected Team Table order");
      const booked = await run(
        ReservationInvitees.use((service) =>
          service.findBookedPeople(getBookedPeopleQuery(stored))
        )
      );
      expect(booked).toEqual(
        Option.some({ contactAttends: true, invitees: people })
      );
    }
  );

  test("keeps the fixed head count check for an Office booker's list", async () => {
    const { id, repository } = await prepareGuestNotices();
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({ reservationDetails: { kind: "office", seats: 2, dayCount: 1 } })
        .where(eq(workspaceReservations.id, id))
    );
    const stored = await repository((reservations) =>
      reservations.findById(id)
    );
    if (!stored) throw new Error("expected Office order");
    const booked = await run(
      ReservationInvitees.use((service) =>
        service.findBookedPeople(getBookedPeopleQuery(stored))
      )
    );
    expect(booked).toEqual(Option.none());
  });

  test("refuses to add guests to Office or to someone else's Team Table", async () => {
    const office = await prepareGuestNotices();
    const table = await prepareGuestNotices({ teamTable: true });
    const emails = [invitee("not-authorized")];
    const results = await Promise.all([
      office.add(emails),
      table.add(emails, false),
    ]);
    for (const result of results) {
      expect(result).toMatchObject({
        failure: { refusal: { reason: "not-found" } },
      });
    }
    expect(office.sent).toEqual([]);
    expect(table.sent).toEqual([]);
  });

  test("refuses to add guests after a Team Table ends", async () => {
    const table = await prepareGuestNotices({ teamTable: true, ended: true });
    expect(await table.add([invitee("ended-table")])).toMatchObject({
      failure: { refusal: { reason: "ended" } },
    });
    expect(table.sent).toEqual([]);
  });

  test("the provider deadline ends a stalled Team Table read without adding a guest", async () => {
    const providerStarted = Deferred.makeUnsafe<void>();
    const { addEffect, id, sent, start } = await prepareGuestNotices({
      teamTable: true,
      beforeBookingRead: () =>
        Deferred.succeed(providerStarted, undefined).pipe(
          Effect.andThen(Effect.never)
        ),
    });
    const result = await run(
      Effect.gen(function* () {
        const adding = yield* Effect.forkChild(
          addEffect([invitee("provider-timeout")])
        );
        yield* Deferred.await(providerStarted);
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(adding);
      }).pipe(atInstant(start))
    );
    expect(result).toMatchObject({ failure: { _tag: "TimeoutError" } });
    const people = await run(
      ReservationInvitees.use((service) => service.listForReservation(id))
    );
    expect(people.map(({ email }) => email)).toEqual([
      invitee("worker-recovery"),
    ]);
    expect(sent).toEqual([]);
  });

  test("a Team Table invitee insert can finish after the provider deadline", async () => {
    const { addEffect, id, sent, start } = await prepareGuestNotices({
      teamTable: true,
    });
    // The invitee's foreign key takes a lock on the order during the insert.
    const holder = await holdPostgresTransaction(
      testDatabase.pool,
      "select id from workspace_reservations where id = $1 for update",
      [id]
    );
    const result = await run(
      Effect.gen(function* () {
        const adding = yield* Effect.forkChild(
          addEffect([invitee("slow-insert")])
        );
        yield* Effect.promise(() =>
          waitForPostgresLockWaiter(testDatabase.pool, {
            condition: "$1::int = any(pg_blocking_pids(pid))",
            values: [holder.pid],
            description: "the invitee insert's foreign key lock",
          })
        ).pipe(
          Effect.andThen(TestClock.adjust("8 seconds")),
          Effect.ensuring(Effect.promise(holder.commit))
        );
        return yield* Fiber.join(adding);
      }).pipe(atInstant(start))
    );
    expect(result).toMatchObject({ success: { added: 1 } });
    expect(sent).toEqual(["invitation"]);
  });

  test("an authorized resend delivers an ended office's pending invitation once", async () => {
    const { acceptedCount, attempts, notices, resend, sent } =
      await prepareGuestNotices({ ended: true });
    const [initial] = await notices();

    const receipt = await resend();
    expect(sent).toEqual(["invitation"]);
    expect(attempts.map(({ noticeId }) => noticeId)).toEqual([initial?.id]);
    expect(await notices()).toEqual([
      expect.objectContaining({
        id: initial?.id,
        settledAt: receipt.invitationSentAt,
      }),
    ]);
    expect(await acceptedCount()).toBe(1);
    await expect(resend()).rejects.toMatchObject({
      _tag: "InvitationResendRefused",
      refusal: { reason: "cooldown", retryAt: receipt.resendAvailableAt },
    });
    expect(sent).toEqual(["invitation"]);
    expect(await notices()).toHaveLength(1);
  });

  test.each(["request-changed", "replay-expired"] as const)(
    "a deliberate resend sends a new email after an invitation ended uncertain (%s)",
    async (uncertainty) => {
      const {
        acceptedCount,
        attempts,
        delivery,
        drain,
        notices,
        resend,
        sent,
        tick,
      } = await prepareGuestNotices();
      delivery.loseProcessAfterAcceptance = true;
      await expect(resend()).rejects.toThrow(
        "Synthetic process loss after provider acceptance"
      );
      delivery.loseProcessAfterAcceptance = false;
      if (uncertainty === "request-changed") delivery.bookerName = "Sam";
      else delivery.simulateExpiredProviderKey = true;

      expect(
        await drain(uncertainty === "request-changed" ? tick(2) : tick(25 * 60))
      ).toMatchObject({ delivered: 0, uncertain: 1 });
      const [uncertain] = await notices();
      expect(uncertain).toMatchObject({ uncertainty });
      // Never told as sent, and never repeated on its own.
      expect(await acceptedCount()).toBe(0);
      expect(await drain(tick(26 * 60))).toMatchObject({ delivered: 0 });
      expect(sent).toEqual(["invitation"]);

      delivery.outage = true;
      await expect(resend()).rejects.toThrow();
      expect(await acceptedCount()).toBe(0);
      expect(sent).toEqual(["invitation"]);
      delivery.outage = false;
      expect(await drain(tick(27 * 60))).toMatchObject({ delivered: 1 });

      expect(sent).toEqual(["invitation", "invitation"]);
      expect(await acceptedCount()).toBe(1);
      expect(attempts.at(-1)?.noticeId).not.toBe(uncertain?.id);
      expect(
        (await notices()).find(({ id }) => id === uncertain?.id)
      ).toMatchObject({ uncertainty });
      await expect(resend()).rejects.toMatchObject({
        _tag: "InvitationResendRefused",
        refusal: { reason: "cooldown" },
      });
    }
  );

  test("a worker recovers an interrupted resend that adopted an ended office's automatic notice", async () => {
    const {
      acceptedCount,
      attempts,
      delivery,
      drain,
      notices,
      resend,
      sent,
      tick,
    } = await prepareGuestNotices({ ended: true });
    const [initial] = await notices();
    delivery.loseProcessAfterAcceptance = true;

    await expect(resend()).rejects.toThrow(
      "Synthetic process loss after provider acceptance"
    );
    expect(await acceptedCount()).toBe(0);
    expect(sent).toEqual(["invitation"]);
    delivery.loseProcessAfterAcceptance = false;
    expect(await drain(tick(1))).toMatchObject({ delivered: 1, uncertain: 0 });
    expect(attempts.map(({ noticeId }) => noticeId)).toEqual([
      initial?.id,
      initial?.id,
    ]);
    expect(sent).toEqual(["invitation"]);
    expect(await notices()).toEqual([
      expect.objectContaining({
        id: initial?.id,
        settledAt: expect.any(Temporal.Instant),
      }),
    ]);
    expect(await acceptedCount()).toBe(1);
  });

  const recordOfficeWithdrawal = (
    id: WorkspaceReservationId,
    submittedAt: Temporal.Instant
  ) => {
    const paidAmount = { value: 10_000, exponent: 2, currency: "CZK" } as const;
    return run(
      Effect.flatMap(WithdrawalRepository, (withdrawals) =>
        withdrawals.record({
          contract: { kind: "reservation", id },
          accountId: fixtureReservationAuthorId,
          locale: "en-US",
          contractLabel: "Synthetic office reservation",
          statementName: "Synthetic Customer",
          submittedAt,
          periodEndsAt: submittedAt.add({ hours: 24 }),
          paidAmount,
          refundAmount: paidAmount,
          refundBasis: { kind: "full" },
          prepareContract: prepareReservationWithdrawal(id),
        })
      ).pipe(Effect.provide(WithdrawalRepository.Default))
    );
  };

  test("a recorded withdrawal blocks office resends while the booking remains confirmed", async () => {
    const { id, delivery, drain, resend, sent, tick } =
      await prepareGuestNotices({ ended: true });
    delivery.loseProcessBeforeDispatch = true;
    await expect(resend()).rejects.toThrow(
      "Synthetic process loss before dispatch"
    );
    delivery.loseProcessBeforeDispatch = false;
    await recordOfficeWithdrawal(id, tick(1));

    await expect(resend()).rejects.toMatchObject({
      _tag: "InvitationResendRefused",
      refusal: { reason: "not-confirmed" },
    });
    expect(await drain(tick(2))).toMatchObject({ delivered: 0, skipped: 1 });
    expect(sent).toEqual([]);
  });

  /** Finishes a recorded withdrawal: the booking ends in Dotypos and here. */
  const finishWithdrawal = async (
    {
      id,
      repository,
      delivery,
    }: Pick<
      Awaited<ReturnType<typeof prepareGuestNotices>>,
      "id" | "repository" | "delivery"
    >,
    cancelledAt: Temporal.Instant
  ) => {
    await repository((reservations) =>
      Effect.gen(function* () {
        const claimed = yield* reservations.claimRequestedCancellation({
          id,
          cause: "customer_withdrawal",
          staleCancellingBefore: cancelledAt.subtract({ hours: 2 }),
        });
        if (!claimed) throw new Error("expected a cancellation claim");
        yield* reservations.completeRequestedCancellation({
          id,
          cancelledAt,
          claimedAt: claimed.updatedAt,
          failureCode: null,
        });
      })
    );
    delivery.providerStatus = "CANCELLED";
  };

  test("a recorded withdrawal drops an office's first invitation, and the guest never hears of the booking", async () => {
    const booking = await prepareGuestNotices({});
    const { id, drain, notices, sent, tick } = booking;
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({ fulfillmentState: "fulfilled", fulfilledAt: tick(0) })
        .where(eq(workspaceReservations.id, id))
    );
    await recordOfficeWithdrawal(id, tick(1));

    expect(await drain(tick(2))).toMatchObject({ delivered: 0, skipped: 1 });
    expect(await notices()).toMatchObject([
      { kind: "invitation", settledAt: tick(2), uncertainty: null },
    ]);

    await finishWithdrawal(booking, tick(3));
    expect(await drain(tick(4))).toMatchObject({ delivered: 0, deferred: 0 });
    expect(sent).toEqual([]);
    expect(await notices()).toHaveLength(1);
  });

  test("a finished withdrawal tells the invited guest, not the one whose invitation was refused", async () => {
    const booking = await prepareGuestNotices({ teamTable: true });
    const { add, delivery, drain, id, sent, tick } = booking;
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({ fulfillmentState: "fulfilled", fulfilledAt: tick(0) })
        .where(eq(workspaceReservations.id, id))
    );
    await drain(tick(1));
    delivery.outage = true;
    await add([invitee("refused-invitation")]);
    delivery.outage = false;
    expect(sent).toEqual(["invitation"]);

    await recordOfficeWithdrawal(id, tick(20));
    await drain(tick(90));
    await finishWithdrawal(booking, tick(100));
    await drain(tick(101));
    expect(sent).toEqual(["invitation", "cancellation"]);
  });

  test("a recorded withdrawal ends an invitation that may already be out without sending it again, and the guest hears of the cancellation", async () => {
    const booking = await prepareGuestNotices({});
    const { attempts, delivery, drain, id, notices, sent, tick } = booking;
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({ fulfillmentState: "fulfilled", fulfilledAt: tick(0) })
        .where(eq(workspaceReservations.id, id))
    );
    delivery.loseProcessAfterAcceptance = true;
    await expect(drain(tick(1))).rejects.toThrow(
      "Synthetic process loss after provider acceptance"
    );
    delivery.loseProcessAfterAcceptance = false;
    await recordOfficeWithdrawal(id, tick(2));

    expect(await drain(tick(3))).toMatchObject({ delivered: 0, uncertain: 1 });
    expect(attempts).toHaveLength(1);
    expect(sent).toEqual(["invitation"]);
    expect(await notices()).toMatchObject([
      { settledAt: tick(3), uncertainty: "not-replayable" },
    ]);

    await finishWithdrawal(booking, tick(4));
    await drain(tick(5));
    expect(sent).toEqual(["invitation", "cancellation"]);
  });

  test("a recorded withdrawal drops a pending restoration notice, and the guest hears of the cancellation", async () => {
    const booking = await prepareGuestNotices({});
    const { delivery, drain, id, notices, repository, sent, tick } = booking;
    await drain(tick(1));
    await repository((reservations) =>
      Effect.gen(function* () {
        yield* testDatabase.db
          .update(workspaceReservations)
          .set({ fulfillmentState: "fulfilled", fulfilledAt: tick(2) })
          .where(eq(workspaceReservations.id, id));
        const claimed = yield* reservations.claimRequestedCancellation({
          cause: "operator",
          id,
          staleCancellingBefore: tick(-120),
        });
        if (!claimed) throw new Error("expected a cancellation claim");
        yield* reservations.completeRequestedCancellation({
          id,
          cancelledAt: tick(4),
          claimedAt: claimed.updatedAt,
          failureCode: null,
        });
        const { transaction } = yield* WorkspaceDatabase;
        yield* transaction(
          reservations.markAdministrationRestored({
            audit: makeTestReservationAuditAttempt(),
            id,
            cancelledAt: tick(4),
            restoredAt: tick(8),
            restorationEmailOwed: false,
          })
        );
      })
    );
    // Dotypos still has the booking while the cancellation waits.
    expect(delivery.providerStatus).toBe("CONFIRMED");
    expect(await recordOfficeWithdrawal(id, tick(9))).toMatchObject({
      recorded: true,
    });

    await drain(tick(10));
    expect(sent).toEqual(["invitation"]);
    expect((await notices()).filter((notice) => !notice.settledAt)).toEqual([]);

    await finishWithdrawal(booking, tick(11));
    await drain(tick(12));
    expect(sent).toEqual(["invitation", "cancellation"]);
    expect((await notices()).filter((notice) => !notice.settledAt)).toEqual([]);
  });

  test.each(["direct", "queued"] as const)(
    "withdrawal waits for a %s resend that already checked the withdrawal ledger",
    async (source) => {
      const ledgerChecked = Deferred.makeUnsafe<void>();
      const continueDispatch = Deferred.makeUnsafe<void>();
      let pauseDispatch = false;
      const { id, delivery, drain, resend, sent, tick } =
        await prepareGuestNotices({
          ended: true,
          beforeBookingRead: () =>
            pauseDispatch
              ? Deferred.succeed(ledgerChecked, undefined).pipe(
                  Effect.andThen(Deferred.await(continueDispatch))
                )
              : Effect.void,
        });
      if (source === "queued") {
        delivery.loseProcessBeforeDispatch = true;
        await expect(resend()).rejects.toThrow(
          "Synthetic process loss before dispatch"
        );
        delivery.loseProcessBeforeDispatch = false;
      }

      pauseDispatch = true;
      const dispatch = source === "direct" ? resend() : drain(tick(1));
      let withdrawal: ReturnType<typeof recordOfficeWithdrawal> | undefined;
      try {
        await Effect.runPromise(
          Deferred.await(ledgerChecked).pipe(Effect.timeout("3 seconds"))
        );
        withdrawal = recordOfficeWithdrawal(id, tick(1));
        await waitForAdvisoryLockWaiter(testDatabase.pool, [
          "reservation-invitee-notices",
          id,
        ]);
        expect(sent).toEqual([]);
      } finally {
        await Effect.runPromise(Deferred.succeed(continueDispatch, undefined));
        await Promise.all([dispatch, withdrawal]);
      }
      expect(await withdrawal).toMatchObject({ recorded: true });
      expect(sent).toEqual(["invitation"]);
    }
  );

  test("skips a stale automatic invitation and recovers a fresh explicit resend before dispatch", async () => {
    const {
      acceptedCount,
      attempts,
      delivery,
      drain,
      notices,
      resend,
      sent,
      tick,
    } = await prepareGuestNotices({ ended: true });
    const [initial] = await notices();

    expect(await drain(tick(1))).toMatchObject({ skipped: 1, delivered: 0 });
    expect(
      (await notices()).find(({ id }) => id === initial?.id)
    ).toMatchObject({
      settledAt: tick(1),
      requestStartedAt: null,
    });
    expect(sent).toEqual([]);
    expect(await acceptedCount()).toBe(0);

    delivery.loseProcessBeforeDispatch = true;
    await expect(resend()).rejects.toThrow(
      "Synthetic process loss before dispatch"
    );
    const [manual] = (await notices()).filter(
      ({ settledAt }) => settledAt === null
    );
    expect(manual).toBeDefined();
    expect(attempts).toEqual([]);
    delivery.loseProcessBeforeDispatch = false;
    expect(await drain(tick(2))).toMatchObject({ delivered: 1 });
    expect(attempts.map(({ noticeId }) => noticeId)).toEqual([manual?.id]);
    expect(sent).toEqual(["invitation"]);
    expect((await notices()).find(({ id }) => id === manual?.id)).toMatchObject(
      {
        settledAt: expect.any(Temporal.Instant),
      }
    );
    expect(await acceptedCount()).toBe(1);
  });

  test("staff cancellation supersedes a resend no guest heard of, and sends nothing", async () => {
    const {
      acceptedCount,
      delivery,
      drain,
      id,
      notices,
      repository,
      resend,
      sent,
      tick,
    } = await prepareGuestNotices({ ended: true });
    const [initial] = await notices();
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({ fulfillmentState: "fulfilled", fulfilledAt: tick(0) })
        .where(eq(workspaceReservations.id, id))
    );

    delivery.loseProcessBeforeDispatch = true;
    await expect(resend()).rejects.toThrow(
      "Synthetic process loss before dispatch"
    );
    delivery.loseProcessBeforeDispatch = false;
    const claim = await repository((orders) =>
      orders.claimRequestedCancellation({
        cause: "operator",
        id,
        staleCancellingBefore: tick(-60),
      })
    );
    if (!claim) throw new Error("expected a staff cancellation claim");

    // Dotypos still reports confirmed while staff cancellation is in flight.
    expect(await drain(tick(1))).toMatchObject({ deferred: 1, delivered: 0 });
    expect(sent).toEqual([]);
    await repository((orders) =>
      orders.completeRequestedCancellation({
        id,
        cancelledAt: tick(2),
        claimedAt: claim.updatedAt,
        failureCode: null,
      })
    );
    delivery.providerStatus = "CANCELLED";

    expect(await drain(tick(3))).toMatchObject({ delivered: 0, deferred: 0 });
    expect(sent).toEqual([]);
    expect(await acceptedCount()).toBe(0);
    expect(
      (await notices()).find(({ id }) => id === initial?.id)
    ).toMatchObject({
      settledAt: tick(2),
      requestStartedAt: null,
    });
  });

  test.each(["office", "table"] as const)(
    "a restored %s booking first invites a guest who never heard of it",
    async (product) => {
      const { cancelByStaff, drain, id, restoreByStaff, sent, tick } =
        await prepareGuestNotices({ teamTable: product === "table" });
      await Effect.runPromise(
        testDatabase.db
          .update(workspaceReservations)
          .set({ fulfillmentState: "fulfilled", fulfilledAt: tick(0) })
          .where(eq(workspaceReservations.id, id))
      );
      await cancelByStaff(tick(1));
      await drain(tick(2));
      expect(sent).toEqual([]);

      await restoreByStaff(tick(1), tick(3));
      await drain(tick(4));
      expect(sent).toEqual(["invitation"]);

      await cancelByStaff(tick(5));
      await drain(tick(6));
      await restoreByStaff(tick(5), tick(7));
      await drain(tick(8));
      expect(sent).toEqual(["invitation", "cancellation", "restoration"]);
    }
  );

  test("retries all guest notice kinds across worker runs and skips superseded cancellation", async () => {
    const {
      id,
      guest,
      start,
      tick,
      delivery,
      notices,
      acceptedCount,
      attempts,
      sent,
      drain,
      resend,
      cancelByStaff,
      restoreByStaff,
    } = await prepareGuestNotices();
    delivery.loseProcessBeforeDispatch = true;
    const [initial] = await notices();
    expect(initial?.kind).toBe("invitation");
    await expect(resend()).rejects.toThrow(
      "Synthetic process loss before dispatch"
    );
    expect(await acceptedCount()).toBe(0);
    expect(attempts).toEqual([]);
    expect(await notices()).toEqual([{ ...initial, explicitResend: true }]);
    delivery.loseProcessBeforeDispatch = false;
    await Promise.all([drain(tick(1)), drain(tick(1))]);
    expect(sent).toEqual(["invitation"]);
    expect(attempts.map(({ noticeId }) => noticeId)).toEqual([initial?.id]);
    expect(await acceptedCount()).toBe(1);
    await expect(resend()).rejects.toMatchObject({
      _tag: "InvitationResendRefused",
      refusal: { reason: "cooldown" },
    });
    expect(await acceptedCount()).toBe(1);

    await Effect.runPromise(
      testDatabase.db
        .update(reservationInvitees)
        .set({ lastInvitationSentAt: start.subtract({ minutes: 2 }) })
        .where(eq(reservationInvitees.id, guest.id))
    );
    delivery.loseProcessAfterAcceptance = true;
    await expect(resend()).rejects.toThrow(
      "Synthetic process loss after provider acceptance"
    );
    expect(await acceptedCount()).toBe(1);
    const manualAttempt = attempts.at(-1);
    expect(manualAttempt?.noticeId).not.toBe(initial?.id);
    expect(sent).toEqual(["invitation", "invitation"]);
    delivery.loseProcessAfterAcceptance = false;
    await drain(tick(2));
    expect(attempts.at(-1)?.noticeId).toBe(manualAttempt?.noticeId);
    expect(sent).toEqual(["invitation", "invitation"]);
    expect(await acceptedCount()).toBe(2);
    const lifecycleAttempts = () =>
      attempts.filter(({ kind }) => kind !== "invitation");
    const lifecycleSends = () => sent.filter((kind) => kind !== "invitation");
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({ fulfillmentState: "fulfilled", fulfilledAt: tick(2) })
        .where(eq(workspaceReservations.id, id))
    );

    await cancelByStaff(tick(4));
    delivery.outage = true;
    expect(await drain(tick(4))).toMatchObject({ deferred: 1, delivered: 0 });
    delivery.outage = false;
    await drain(tick(6));
    expect(lifecycleSends()).toEqual(["cancellation"]);
    expect(lifecycleAttempts()[0]?.noticeId).toBe(
      lifecycleAttempts()[1]?.noticeId
    );

    await restoreByStaff(tick(4), tick(8));
    delivery.outage = true;
    expect(await drain(tick(8))).toMatchObject({ deferred: 1, delivered: 0 });
    expect(lifecycleAttempts()[2]).toMatchObject({
      kind: "restoration",
      access: "link",
    });
    delivery.outage = false;
    await drain(tick(10));
    expect(lifecycleSends()).toEqual(["cancellation", "restoration"]);
    expect(lifecycleAttempts()[2]?.noticeId).toBe(
      lifecycleAttempts()[3]?.noticeId
    );

    await cancelByStaff(tick(12));
    delivery.outage = true;
    await drain(tick(12));
    await restoreByStaff(tick(12), tick(13));
    delivery.outage = false;
    await drain(tick(15));
    expect(lifecycleSends()).toEqual([
      "cancellation",
      "restoration",
      "restoration",
    ]);

    await cancelByStaff(tick(20));
    delivery.loseProcessAfterAcceptance = true;
    await expect(drain(tick(20))).rejects.toThrow(
      "Synthetic process loss after provider acceptance"
    );
    delivery.loseProcessAfterAcceptance = false;
    const beforeMatchingReplay = sent.length;
    const interruptedId = attempts.at(-1)?.noticeId;
    delivery.outage = true;
    expect(await drain(tick(21))).toMatchObject({ delivered: 0, deferred: 1 });
    expect(
      (await notices()).find(({ id }) => id === interruptedId)
    ).toMatchObject({ uncertainty: null, requestStartedAt: tick(20) });
    delivery.outage = false;
    expect(await drain(tick(23))).toMatchObject({ delivered: 1, uncertain: 0 });
    expect(sent).toHaveLength(beforeMatchingReplay);
    expect(attempts.at(-1)?.noticeId).toBe(attempts.at(-2)?.noticeId);

    await restoreByStaff(tick(20), tick(25));
    delivery.loseProcessAfterAcceptance = true;
    await expect(drain(tick(25))).rejects.toThrow();
    delivery.loseProcessAfterAcceptance = false;
    delivery.bookerName = "Sam";
    const beforeChangedReplay = attempts.length;
    expect(await drain(tick(26))).toMatchObject({ delivered: 0, uncertain: 1 });
    expect(attempts).toHaveLength(beforeChangedReplay);
    expect(
      (await notices()).find(({ id }) => id === attempts.at(-1)?.noticeId)
    ).toMatchObject({
      uncertainty: "request-changed",
      requestStartedAt: tick(25),
    });

    await cancelByStaff(tick(28));
    delivery.loseProcessAfterAcceptance = true;
    await expect(drain(tick(28))).rejects.toThrow();
    delivery.loseProcessAfterAcceptance = false;
    delivery.simulateExpiredProviderKey = true;
    const beforeExpiryReplay = attempts.length;
    const expired = tick(28).add({ hours: 25 });
    expect(await drain(expired)).toMatchObject({ delivered: 0, uncertain: 1 });
    expect(attempts).toHaveLength(beforeExpiryReplay);
    expect(
      (await notices()).find(({ id }) => id === attempts.at(-1)?.noticeId)
    ).toMatchObject({
      uncertainty: "replay-expired",
      requestStartedAt: tick(28),
    });

    await restoreByStaff(tick(28), expired.add({ minutes: 1 }));
    delivery.outage = true;
    expect(await drain(expired.add({ minutes: 1 }))).toMatchObject({
      delivered: 0,
      deferred: 1,
    });
    expect(
      (await notices()).find(({ id }) => id === attempts.at(-1)?.noticeId)
    ).toMatchObject({
      uncertainty: null,
      requestStartedAt: null,
      requestFingerprint: null,
    });
    delivery.outage = false;
    delivery.bookerName = "Robin";
    expect(await drain(expired.add({ hours: 25 }))).toMatchObject({
      delivered: 1,
      uncertain: 0,
    });
    delivery.simulateExpiredProviderKey = false;
    const nextCancellation = expired.add({ hours: 26 });
    await cancelByStaff(nextCancellation);
    delivery.loseProcessAfterAcceptance = true;
    await expect(drain(nextCancellation)).rejects.toThrow(
      "Synthetic process loss after provider acceptance"
    );
    delivery.loseProcessAfterAcceptance = false;
    const superseded = attempts.at(-1)?.noticeId;
    await restoreByStaff(
      nextCancellation,
      nextCancellation.add({ minutes: 1 })
    );
    await drain(nextCancellation.add({ minutes: 2 }));
    expect(
      attempts.filter(({ noticeId }) => noticeId === superseded)
    ).toHaveLength(1);
    expect((await notices()).find(({ id }) => id === superseded)).toMatchObject(
      {
        uncertainty: "superseded",
      }
    );
  });

  test("signed-in invitation history includes Office and Team Table for the matching address only", async () => {
    const id = await insertReservation();
    const tableOrderId = await insertReservation();
    await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({
          reservationContactAttends: false,
          reservationDetails: { kind: "office", seats: 1, dayCount: 1 },
        })
        .where(eq(workspaceReservations.id, id))
    );
    const [tableOrder] = await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({
          reservationContactAttends: true,
          reservationDetails: defaultTableDetails,
        })
        .where(eq(workspaceReservations.id, tableOrderId))
        .returning({ providerId: workspaceReservations.dotyposReservationId })
    );
    if (!tableOrder?.providerId) throw new Error("expected Team Table hold");
    const providerId = DotyposReservationIdSchema.make(tableOrder.providerId);
    const assignedTableId = DotyposTableIdSchema.make("invited-team-table");
    const accessStartsAt = Temporal.Instant.from("2027-01-20T10:15:00Z");
    const accessEndsAt = accessStartsAt.add({ hours: 1 });
    const tableCode = "123456";
    const address = invitee("signed-in-history");
    await record(id, { contactAttends: false, invitees: [address] });
    await record(tableOrderId, { contactAttends: true, invitees: [address] });
    const matched = await Effect.runPromise(fixtures.customerAccount());
    const unrelated = await Effect.runPromise(fixtures.customerAccount());
    const history = (accountId: typeof matched, email: string) =>
      run(
        Effect.flatMap(CustomerInvitedReservationsService, (service) =>
          service.load("en-US")
        ).pipe(
          Effect.provide(
            CustomerInvitedReservationsService.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  WorkspaceReservationRepository.Default,
                  Layer.mock(CurrentCustomerAccount, {
                    requireActive: Effect.succeed({
                      ...testCustomerSession,
                      accountId,
                      email: reservationCustomerEmailSchema.make(email),
                    }),
                  }),
                  Layer.mock(CustomerAccountLinkRepository, {
                    find: () => Effect.succeed(null),
                  }),
                  Layer.mock(ReservationRecords, {
                    listByIds: (ids) =>
                      Effect.succeed(
                        ids.includes(providerId)
                          ? [
                              {
                                id: providerId,
                                status: "CONFIRMED",
                                _tableId: assignedTableId,
                                startDate: accessStartsAt.toString(),
                                endDate: accessEndsAt.toString(),
                                seats: "3",
                              },
                            ]
                          : []
                      ),
                  }),
                  Layer.mock(DotyposService, {
                    getCustomer: () => Effect.succeedNone,
                    getTables: () =>
                      Effect.succeed([
                        {
                          id: assignedTableId,
                          _cloudId: DotyposCloudIdSchema.make("fixture"),
                          name: "Team Table 12",
                          enabled: true,
                          display: true,
                          tags: [],
                          seats: "3",
                        },
                      ]),
                  }),
                  Layer.mock(ReservationAccessService, {
                    getAccessWithLiveRecord: ({ orderId }) => {
                      expect(orderId).toBe(tableOrderId);
                      return Effect.succeed({
                        state: "available",
                        code: tableCode,
                        accessStartsAt,
                        accessEndsAt,
                        viewer: "invitee",
                      });
                    },
                  })
                )
              )
            )
          ),
          atInstant(accessStartsAt)
        )
      );
    expect(await history(matched, address)).toMatchObject({
      current: [
        {
          orderId: tableOrderId,
          product: {
            kind: "other",
            family: "table",
            teamTable: defaultTableDetails,
          },
          productName: "Team Table",
          status: "confirmed",
          todayAccess: {
            code: tableCode,
            accessStartsAt: accessStartsAt.toString(),
            accessEndsAt: accessEndsAt.toString(),
            tableName: "Team Table 12",
          },
        },
        { orderId: id, product: { kind: "office" } },
      ],
      past: [],
    });
    await Effect.runPromise(
      insertContractWithdrawal(testDatabase.db, { contractId: tableOrderId })
    );
    const afterWithdrawal = await history(matched, address);
    const withdrawn = [
      ...afterWithdrawal.current,
      ...afterWithdrawal.past,
    ].find(({ orderId }) => orderId === tableOrderId);
    expect(withdrawn?.status).toBe("cancelled");
    expect(withdrawn?.todayAccess).toBeUndefined();
    expect(
      await history(unrelated, testEmailAddress("unrelated-history"))
    ).toEqual({
      current: [],
      past: [],
    });
  });

  /** The invited list of a new account with `address`, over `records`. */
  const invitedListOf = async (
    address: InviteeEmail,
    records: ReservationRecords["Service"]["listByIds"] = () =>
      Effect.succeed([])
  ) => {
    const accountId = await Effect.runPromise(fixtures.customerAccount());
    return Effect.flatMap(CustomerInvitedReservationsService, (service) =>
      service.load("en-US")
    ).pipe(
      Effect.provide(
        CustomerInvitedReservationsService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              WorkspaceReservationRepository.Default,
              Layer.mock(CurrentCustomerAccount, {
                requireActive: Effect.succeed({
                  ...testCustomerSession,
                  accountId,
                  email: reservationCustomerEmailSchema.make(address),
                }),
              }),
              Layer.mock(CustomerAccountLinkRepository, {
                find: () => Effect.succeed(null),
              }),
              Layer.mock(ReservationRecords, { listByIds: records }),
              Layer.mock(DotyposService, {
                getCustomer: () => Effect.succeedNone,
              }),
              Layer.mock(ReservationAccessService, {
                getAccessWithLiveRecord: () =>
                  Effect.succeed({ state: "unavailable" }),
              })
            )
          )
        )
      )
    );
  };

  const inviteToOffice = async (address: InviteeEmail) => {
    const id = await insertReservation();
    const [held] = await Effect.runPromise(
      testDatabase.db
        .update(workspaceReservations)
        .set({
          reservationContactAttends: false,
          reservationDetails: { kind: "office", seats: 1, dayCount: 1 },
        })
        .where(eq(workspaceReservations.id, id))
        .returning({ providerId: workspaceReservations.dotyposReservationId })
    );
    await record(id, { contactAttends: false, invitees: [address] });
    if (!held?.providerId) throw new Error("expected an office hold");
    return { id, providerId: DotyposReservationIdSchema.make(held.providerId) };
  };

  test("lists invitations of every length by their start", async () => {
    const address = invitee("overnight-invited");
    const spans = {
      severalDays: ["2026-12-28T08:00:00Z", "2027-01-02T09:30:00Z"],
      overnight: ["2027-01-01T22:00:00Z", "2027-01-02T09:00:00Z"],
      sameDay: ["2027-01-02T06:00:00Z", "2027-01-02T07:00:00Z"],
    } as const;
    const overnight = await inviteToOffice(address);
    const sameDay = await inviteToOffice(address);
    const severalDays = await inviteToOffice(address);
    const spanOf = new Map([
      [overnight.providerId, spans.overnight],
      [sameDay.providerId, spans.sameDay],
      [severalDays.providerId, spans.severalDays],
    ]);
    const list = await invitedListOf(address, (ids) =>
      Effect.succeed(
        ids.flatMap((id) => {
          const span = spanOf.get(id);
          return span === undefined
            ? []
            : [
                {
                  id,
                  status: "CONFIRMED",
                  startDate: span[0],
                  endDate: span[1],
                },
              ];
        })
      )
    );
    const at = (now: string) =>
      run(list.pipe(atInstant(Temporal.Instant.from(now))));

    const before = await at("2026-12-20T10:00:00Z");
    expect(before.past).toEqual([]);
    expect(before.current.map(({ orderId }) => orderId)).toEqual([
      severalDays.id,
      overnight.id,
      sameDay.id,
    ]);
    const after = await at("2027-01-02T10:00:00Z");
    expect(after.current).toEqual([]);
    expect(after.past.map(({ orderId }) => orderId)).toEqual([
      sameDay.id,
      overnight.id,
      severalDays.id,
    ]);
  });

  test("looks up the withdrawals of a whole invited list in one query", async () => {
    const address = invitee("many-invited");
    const loaded = await invitedListOf(address);
    const list = () => run(captureDatabaseQueryLogsWithExit(loaded));
    const lookups: number[] = [];
    for (const size of [1, 4]) {
      while (reservationIds.length < size) await inviteToOffice(address);
      const { exit, logs } = await list();
      if (Exit.isFailure(exit)) throw new Error("expected the invited list");
      expect([...exit.value.current, ...exit.value.past]).toHaveLength(size);
      lookups.push(
        logs.filter(({ query }) => query.includes("contract_withdrawals"))
          .length
      );
    }
    expect(lookups).toEqual([1, 1]);
  });

  test("drains more than one retention batch even when the oldest address fails", async () => {
    const first = await insertReservation();
    const rest = await insertReservation();
    await record(
      first,
      { contactAttends: false, invitees: [invitee("retention-provider-down")] },
      {
        accessEndsAt: Temporal.Instant.from("2027-01-01T23:00:00Z"),
      }
    );
    await record(
      rest,
      {
        contactAttends: false,
        invitees: Array.from({ length: 27 }, (_, index) =>
          invitee(`retention-${index}`)
        ),
      },
      {
        accessEndsAt: Temporal.Instant.from("2027-01-02T23:00:00Z"),
      }
    );
    const now = Temporal.Instant.from("2027-03-01T00:00:00Z");
    const purge = (at: Temporal.Instant, outage: boolean) =>
      run(
        Effect.flatMap(ReservationInviteeRetention, (retention) =>
          retention.purgeDue({ now: at, limit: 25 })
        ).pipe(
          Effect.provide(
            ReservationInviteeRetention.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(CustomerAccountSections, {}),
                  Layer.mock(CustomerDotyposAdapter, {
                    classifyExactEmailCustomers: (email) =>
                      outage && email === invitee("retention-provider-down")
                        ? Effect.fail(
                            new DotyposUnavailable({
                              operation: "findCustomer",
                              reason: "server",
                              message: "Synthetic provider outage",
                            })
                          )
                        : Effect.succeed({ kind: "not-found" }),
                  })
                )
              )
            )
          )
        )
      );

    expect(await purge(now, true)).toEqual({
      deleted: 27,
      reduced: 0,
      failed: 1,
    });
    expect(
      await run(
        ReservationInvitees.use((invitees) => invitees.listForReservation(rest))
      )
    ).toEqual([]);
    expect(await purge(now.add({ hours: 24 }), false)).toEqual({
      deleted: 1,
      reduced: 0,
      failed: 0,
    });
  });

  test("keeps a reduced row's customer link and deletes it with the account", async () => {
    const reservationId = await insertReservation();
    await record(reservationId, {
      contactAttends: false,
      invitees: [invitee("linked")],
    });
    const account = await Effect.runPromise(fixtures.customerAccount());
    const [row] = await run(
      ReservationInvitees.use((invitees) =>
        invitees.listForReservation(reservationId)
      )
    );
    if (!row) throw new Error("missing invitee row");

    await run(
      ReservationInvitees.use((invitees) =>
        invitees.reduceToCustomerLink({
          inviteeId: row.id,
          link: { customerAccountId: account },
        })
      )
    );
    const reduced = await run(
      ReservationInvitees.use((invitees) =>
        Effect.all({
          listed: invitees.listForReservation(reservationId),
          invited: invitees.findInvitedReservations({
            accountId: account,
            email: testEmailAddress("someone-else"),
          }),
        })
      )
    );
    expect(reduced.listed[0]?.email).toBeNull();
    expect(reduced.invited).toContain(reservationId);

    await run(
      ReservationInvitees.use((invitees) =>
        invitees.deleteForAccount({
          accountId: account,
          email: testEmailAddress("deleted-invitee"),
        })
      )
    );
    expect(
      await run(
        ReservationInvitees.use((invitees) =>
          invitees.listForReservation(reservationId)
        )
      )
    ).toEqual([]);
  });
});
