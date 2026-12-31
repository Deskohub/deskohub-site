import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  DotyposCustomerSchema,
  type DotyposOperation,
  DotyposTableSchema,
  DotyposUnavailable,
  DotyposUncertain,
  DotyposVersionConflict,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { changePass } from "@deskohub/workspace-backend/features/passes/admin/change-pass";
import { readPassActions } from "@deskohub/workspace-backend/features/passes/admin/pass-action-data";
import {
  PassReservationCancellationFailed,
  PassReservationCanceller,
} from "@deskohub/workspace-backend/features/passes/admin/pass-reservation-canceller";
import { CoworkPassesReleaseGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { storedActionOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { CurrentAdministrator } from "@/features/administrators/backend/current-administrator";
import { orderIdSchema } from "@/features/order";
import { getWorkspaceDate } from "@/features/reservation/reservation-date";
import { currencyCZK } from "@/shared/money/currencies";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { overlapNewLogins } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { passActionInputSchema } from "./pass-action-input";
import { getPassShorteningRefund, passValidityEnd } from "./pass-adjustments";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "changes the pass page offers on disposable PostgreSQL",
  () => {
    let database: WorkspacePostgresSuiteDatabase;
    const operator = {
      accountId: customerAccountIdSchema.make(crypto.randomUUID()),
      email: testEmailAddress("pass-form-operator"),
    };
    const today = getWorkspaceDate(Temporal.Now.instant());
    const day = (offset: number) =>
      plainDateStringSchema.make(today.add({ days: offset }).toString());
    /** Whether Dotypos refuses the next request for an operation. */
    let refuses = (_operation: DotyposOperation) => false;
    /** What happens while Dotypos handles an operation, before it's done. */
    let meanwhile = (_operation: DotyposOperation): Effect.Effect<void> =>
      Effect.void;
    let reassignmentConflicts = (_operation: DotyposOperation) => false;
    /** A reservation may be created even if the answer never arrives. */
    let answering = (
      _operation: DotyposOperation
    ): Effect.Effect<void, DotyposUncertain> => Effect.void;
    /** Whether a booking the pass paid for can be cancelled. */
    let bookingsCancel = true;
    beforeEach(() => {
      refuses = () => false;
      reassignmentConflicts = () => false;
      meanwhile = () => Effect.void;
      answering = () => Effect.void;
      bookingsCancel = true;
    });
    const provider = makeInMemoryDotypos({
      tables: [
        Schema.decodeUnknownSync(DotyposTableSchema)({
          id: "4161",
          _cloudId: "1",
          display: true,
          enabled: true,
          name: "Synthetic open space",
          seats: "60",
          tags: ["cowork:open-space"],
        }),
      ],
    });

    const unlessRefused = <A, E>(
      operation: DotyposOperation,
      answer: Effect.Effect<A, E>
    ) =>
      Effect.gen(function* () {
        if (refuses(operation))
          return yield* new DotyposUnavailable({ operation, reason: "server" });
        yield* meanwhile(operation);
        return yield* answer;
      });
    const { service } = provider;
    const dotypos = DotyposServiceMock({
      ...service,
      // Every seeded holder is linked, so only a new address is looked up.
      findCustomer: () => Effect.succeed({ _tag: "NotFound", matches: [] }),
      createCustomer: ({ email, firstName }) =>
        Effect.succeed(
          Schema.decodeUnknownSync(DotyposCustomerSchema)({
            id: "4163",
            _cloudId: "1",
            email,
            firstName,
            points: "0",
            flags: "0",
            display: true,
            deleted: false,
          })
        ),
      createReservation: (input) =>
        unlessRefused(
          "createReservation",
          service.createReservation(input)
        ).pipe(Effect.tap(() => answering("createReservation"))),
      listReservations: (input) =>
        unlessRefused("listReservations", service.listReservations(input)),
      reassignReservationCustomerIfMatches: (input) =>
        unlessRefused(
          "reassignReservationCustomerIfMatches",
          Effect.gen(function* () {
            const operation = "reassignReservationCustomerIfMatches";
            if (reassignmentConflicts(operation))
              return yield* new DotyposVersionConflict({
                operation,
                message: "Synthetic",
              });
            return yield* service.reassignReservationCustomerIfMatches(input);
          })
        ),
      setReservationStatusIf: (input) =>
        unlessRefused(
          "setReservationStatusIf",
          service.setReservationStatusIf(input)
        ),
    });

    beforeAll(async () => {
      database = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("pass_action_data")
      );
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, '4160')",
        [operator.accountId]
      );
      await database.pool.query(
        `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
         values ($1, $2, 'Synthetic Operator', true, now(), now())`,
        [operator.accountId, operator.email]
      );
    });

    afterAll(async () => database?.close());

    const services = () =>
      Layer.mergeAll(
        database.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
        Layer.succeed(CurrentAdministrator, operator),
        dotypos,
        CoworkPassesReleaseGate.fromDecision(true),
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(database.layer)
        ),
        Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
          listLimitations: () => Effect.succeed([]),
        }),
        Layer.succeed(PassReservationCanceller, {
          cancel: () =>
            Effect.suspend(() =>
              bookingsCancel
                ? Effect.void
                : Effect.fail(
                    new PassReservationCancellationFailed({
                      cause: "Synthetic refusal",
                    })
                  )
            ),
        })
      );
    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof services>>>
    ) => Effect.runPromise(Effect.provide(effect, services()));

    const seedHolder = async () => {
      const id = customerAccountIdSchema.make(crypto.randomUUID());
      const email = testEmailAddress(`pass-form-${id.slice(0, 8)}`);
      await database.pool.query(
        "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
        [id, `pass-form-${id}`]
      );
      await database.pool.query(
        `insert into auth."user" (id, email, name, email_verified, created_at, updated_at)
         values ($1, $2, 'Synthetic Holder', true, now(), now())`,
        [id, email]
      );
      return { id, email };
    };

    const seedPass = async (
      holder: string,
      pass: {
        readonly product: "entry-pack" | "unlimited";
        readonly from: number;
        readonly until: number;
        readonly paid?: number;
        readonly renews?: string;
      }
    ) => {
      const passId = orderIdSchema.make(crypto.randomUUID());
      const attemptId = crypto.randomUUID();
      await database.pool.query(
        `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at, fulfilled_at, active_payment_attempt_id)
         values ($1, 'pass-purchase', '4162', 'paid', 'fulfilled', now(), now(), $2)`,
        [passId, attemptId]
      );
      await database.pool.query(
        `insert into payment_attempts (id, order_id, provider, state, provider_order_id, amount_value, amount_exponent, currency)
         values ($1, $2, 'nexi', 'paid', $1, $3, 2, 'CZK')`,
        [attemptId, passId, pass.paid ?? 300_000]
      );
      await database.pool.query(
        `insert into pass_purchases
         (id, buyer_account_id, holder_account_id, product, tier, entry_count, unlimited_coffee, status, valid_from, valid_until, renews_pass_id, quote, locale, created_at)
         values ($1, $2, $2, $3, 'open-space', $4, $5, 'active', $6, $7, $8, '{}', 'en-US', now())`,
        [
          passId,
          holder,
          pass.product,
          pass.product === "entry-pack" ? 5 : null,
          pass.product === "unlimited" ? false : null,
          day(pass.from),
          day(pass.until),
          pass.renews ?? null,
        ]
      );
      return { passId, attemptId };
    };

    const claimEntry = async (
      passId: string,
      holder: string,
      offset: number,
      status: "consumed" | "reserved"
    ) => {
      const reservation = await Effect.runPromise(
        workspaceFixtures(database.db).reservation({
          stage: { reservation: "draft" },
          author: customerAccountIdSchema.make(holder),
        })
      );
      await database.pool.query(
        "insert into pass_entry_claims (reservation_id, pass_id, date, status) values ($1, $2, $3, $4)",
        [reservation.id, passId, day(offset), status]
      );
    };

    const refundInNexi = (attemptId: string, value: number) =>
      database.pool.query(
        "update payment_attempts set refund_state = 'refunded', refunded_amount_value = $2, refunded_at = now() where id = $1",
        [attemptId, value]
      );

    const offered = async (passId: string) => {
      const { adjustment } = Option.getOrThrow(
        await run(readPassActions(orderIdSchema.make(passId)))
      );
      if (!adjustment) throw new Error("Missing pass adjustment");
      return adjustment;
    };

    /** What the form suggests for a new last day, from what the page gives it. */
    const suggested = async (passId: string, lastDay: string) => {
      const pass = await offered(passId);
      if (pass.paidValue === null) throw new Error("Missing paid amount");
      return Math.min(
        pass.refundLimit,
        getPassShorteningRefund({
          ...pass,
          paid: currencyCZK(pass.paidValue),
          newValidUntil: passValidityEnd(plainDateStringSchema.make(lastDay)),
          credits: pass.refundCredits,
        })
      );
    };

    const refusalOf = (reason: string) => ({
      _tag: "Failure",
      failure: { _tag: "PassChangeRefused", reason },
    });

    const requestFor = Schema.decodeUnknownSync(passActionInputSchema);
    const change = (input: (typeof passActionInputSchema.Encoded)["change"]) =>
      run(
        Effect.result(
          changePass(
            requestFor({
              requestId: crypto.randomUUID(),
              reason: "Fixture change",
              change: input,
            }),
            "en-US"
          )
        )
      );

    /** An Unlimited pass with every day booked, as the server's changes need. */
    const grantUnlimited = async (email: string, from: number) => {
      const granted = await change({
        _tag: "grant",
        email,
        selection: { tier: "open-space", startDate: day(from), coffee: false },
      });
      expect(granted).toMatchObject({ success: { status: "completed" } });
      return Result.getOrThrow(granted).passId;
    };

    test("a refund made in Nexi leaves only the rest of the unused share to suggest", async () => {
      const { id } = await seedHolder();
      const { passId, attemptId } = await seedPass(id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      await claimEntry(passId, id, -1, "consumed");
      expect((await offered(passId)).cancellationRefund).toBe(240_000);

      await refundInNexi(attemptId, 50_000);
      expect(await offered(passId)).toMatchObject({
        cancellationRefund: 190_000,
        unassignedRefund: 50_000,
        refundLimit: 250_000,
      });
    });

    test("a recorded shortening refund counts once, before and after Nexi pays it", async () => {
      const { id } = await seedHolder();
      const { passId, attemptId } = await seedPass(id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      expect(
        await change({
          _tag: "validity",
          passId,
          expectedValidUntil: day(50),
          lastDay: day(39),
          refundValue: 50_000,
        })
      ).toMatchObject({ _tag: "Success", success: { status: "completed" } });
      const suggestion = { cancellationRefund: 250_000, unassignedRefund: 0 };
      expect(await offered(passId)).toMatchObject(suggestion);

      await refundInNexi(attemptId, 50_000);
      expect(await offered(passId)).toMatchObject(suggestion);
    });

    test.each([
      ["part of the first step", [26, 18], [30_000, 80_000]],
      ["all of the first step", [29, 24, 18], [0, 50_000, 60_000]],
      ["several whole steps", [32, 30, 18], [0, 0, 110_000]],
    ])(
      "a refund made in Nexi that covers %s is taken off only once",
      async (_covers, lastDays, amounts) => {
        const { id } = await seedHolder();
        const { passId, attemptId } = await seedPass(id, {
          product: "unlimited",
          from: 5,
          until: 35,
        });
        await refundInNexi(attemptId, 50_000);
        expect(await suggested(passId, day(18))).toBe(110_000);

        const accepted: number[] = [];
        let validUntil = 35;
        for (const lastDay of lastDays) {
          const refundValue = await suggested(passId, day(lastDay));
          expect(
            await change({
              _tag: "validity",
              passId,
              expectedValidUntil: day(validUntil),
              lastDay: day(lastDay),
              refundValue,
            })
          ).toMatchObject({ success: { status: "completed" } });
          accepted.push(refundValue);
          validUntil = lastDay + 1;
        }
        expect(accepted).toEqual(amounts);
      }
    );

    test("a deleted holder's Unlimited pass offers reassignment and cancellation, not a new last day", async () => {
      const holder = await seedHolder();
      const passId = await grantUnlimited(holder.email, 5);
      const pack = await seedPass(holder.id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      await database.pool.query(
        "update customer_accounts set deleted_at = now(), dotypos_customer_id = null where id = $1",
        [holder.id]
      );
      expect((await offered(passId)).refusals).toEqual({
        validity: "holder-unavailable",
        reassign: null,
        cancel: null,
      });
      for (const lastDay of [day(30), day(36)]) {
        expect(
          await change({
            _tag: "validity",
            passId,
            expectedValidUntil: day(35),
            lastDay,
            refundValue: 0,
          })
        ).toMatchObject(refusalOf("holder-unavailable"));
      }
      expect((await offered(pack.passId)).refusals.validity).toBeNull();
      const recipient = await seedHolder();
      expect(
        await change({
          _tag: "reassign",
          passId,
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        })
      ).toMatchObject({ _tag: "Success" });
    });

    test("an expired Entry pack nobody used isn't offered for reassignment", async () => {
      const { id } = await seedHolder();
      const { passId } = await seedPass(id, {
        product: "entry-pack",
        from: -40,
        until: 0,
      });
      expect((await offered(passId)).offersReassignment).toBe(false);
      await claimEntry(passId, id, -20, "consumed");
      expect(await offered(passId)).toMatchObject({
        offersReassignment: true,
        refusals: { reassign: "first-use" },
      });
    });

    test("a renewed Unlimited pass offers only cancellation", async () => {
      const holder = await seedHolder();
      const { passId } = await seedPass(holder.id, {
        product: "unlimited",
        from: 5,
        until: 35,
      });
      expect((await offered(passId)).refusals).toEqual({
        validity: null,
        reassign: null,
        cancel: null,
      });
      await seedPass(holder.id, {
        product: "unlimited",
        from: 35,
        until: 65,
        renews: passId,
      });

      expect((await offered(passId)).refusals).toEqual({
        validity: "successor-present",
        reassign: "successor-present",
        cancel: null,
      });
    });

    test("the server refuses to extend, shorten or reassign a renewed pass because of its renewal", async () => {
      const holder = await seedHolder();
      const recipient = await seedHolder();
      const passId = await grantUnlimited(holder.email, 5);
      await seedPass(holder.id, {
        product: "unlimited",
        from: 35,
        until: 65,
        renews: passId,
      });
      for (const attempt of [
        {
          _tag: "validity",
          expectedValidUntil: day(35),
          lastDay: day(36),
          refundValue: 0,
        },
        {
          _tag: "validity",
          expectedValidUntil: day(35),
          lastDay: day(30),
          refundValue: 0,
        },
        {
          _tag: "reassign",
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        },
      ] as const) {
        expect(await change({ passId, ...attempt })).toMatchObject(
          refusalOf("successor-present")
        );
      }
    });

    test("extending an Unlimited pass stops before the holder's next one", async () => {
      const { id } = await seedHolder();
      const { passId } = await seedPass(id, {
        product: "unlimited",
        from: 5,
        until: 35,
      });
      await seedPass(id, { product: "unlimited", from: 40, until: 70 });
      expect((await offered(passId)).validityRange).toEqual({
        earliest: day(5),
        latest: day(39),
      });
    });

    test("the server names an overlap with another Unlimited pass", async () => {
      const holder = await seedHolder();
      const recipient = await seedHolder();
      const passId = await grantUnlimited(holder.email, 5);
      await seedPass(holder.id, { product: "unlimited", from: 40, until: 70 });
      await seedPass(recipient.id, {
        product: "unlimited",
        from: 10,
        until: 40,
      });

      for (const attempt of [
        {
          _tag: "validity",
          expectedValidUntil: day(35),
          lastDay: day(40),
          refundValue: 0,
        },
        {
          _tag: "reassign",
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        },
        {
          _tag: "grant",
          email: recipient.email,
          selection: { tier: "open-space", startDate: day(12), coffee: false },
        },
      ] as const) {
        expect(
          await change(
            attempt._tag === "grant" ? attempt : { passId, ...attempt }
          )
        ).toMatchObject(refusalOf("overlapping-pass"));
      }
    });

    describe("the login of a recipient who has none", () => {
      const newAddress = () =>
        testEmailAddress(`pass-new-${crypto.randomUUID().slice(0, 8)}`);
      const loginsOf = async (email: string) =>
        (
          await database.pool.query(
            `select id from auth."user" where email = $1`,
            [email]
          )
        ).rows;
      const countAccounts = async () =>
        (
          await database.pool.query(
            "select count(*)::int as count from customer_accounts"
          )
        ).rows[0]?.count;
      const seedUnverifiedLogin = async (email: string) => {
        const id = customerAccountIdSchema.make(crypto.randomUUID());
        await database.pool.query(
          "insert into customer_accounts (id) values ($1)",
          [id]
        );
        await database.pool.query(
          `insert into auth."user" (id, email, name) values ($1, $2, '')`,
          [id, email]
        );
        return id;
      };
      const pack = { kind: "entry-pack", tier: "open-space", size: 5 } as const;

      /** Changes staff may ask for with an address, each refused. */
      const refusedChanges = {
        "an Unlimited grant without a free desk": async () => ({
          reason: "capacity",
          change: {
            _tag: "grant" as const,
            selection: { tier: "reserved-desk" as const, startDate: day(5) },
            recipientName: "Synthetic Recipient",
          },
        }),
        "an Entry pack reassignment after its first use": async () => {
          const holder = await seedHolder();
          const { passId } = await seedPass(holder.id, {
            product: "entry-pack",
            from: 0,
            until: 50,
          });
          await claimEntry(passId, holder.id, 3, "reserved");
          return {
            reason: "first-use",
            change: {
              _tag: "reassign" as const,
              passId,
              expectedHolderAccountId: holder.id,
              expectedHolderVersion: 0,
            },
          };
        },
        "an Unlimited reassignment of a pass that changed": async () => {
          const holder = await seedHolder();
          const { passId } = await seedPass(holder.id, {
            product: "unlimited",
            from: 5,
            until: 35,
          });
          return {
            reason: "changed",
            change: {
              _tag: "reassign" as const,
              passId,
              expectedHolderAccountId: holder.id,
              expectedHolderVersion: 7,
              recipientName: "Synthetic Recipient",
            },
          };
        },
      };

      test.each(Object.entries(refusedChanges))(
        "is not left behind by %s",
        async (_name, arrange) => {
          const { reason, change: asked } = await arrange();
          const email = newAddress();
          const accounts = await countAccounts();

          expect(await change({ ...asked, email })).toMatchObject(
            refusalOf(reason)
          );

          expect(await loginsOf(email)).toEqual([]);
          expect(await countAccounts()).toBe(accounts);

          // A login that was there already is not the refused change's to remove.
          const existing = await seedUnverifiedLogin(email);
          expect(await change({ ...asked, email })).toMatchObject(
            refusalOf(reason)
          );
          expect(await loginsOf(email)).toEqual([{ id: existing }]);
        }
      );

      test("holds the pass that was granted or reassigned to it", async () => {
        const [first, second] = [newAddress(), newAddress()];
        const granted = await change({
          _tag: "grant",
          email: first,
          selection: pack,
          recipientName: "Synthetic Recipient",
        });
        expect(granted).toMatchObject({ success: { status: "completed" } });
        const { passId } = Result.getOrThrow(granted);
        const holderOf = async () =>
          (
            await database.pool.query(
              "select holder_account_id as id from pass_purchases where id = $1",
              [passId]
            )
          ).rows;
        const [holder] = await loginsOf(first);
        expect(await holderOf()).toEqual([holder]);

        const reassigned = await change({
          _tag: "reassign",
          passId,
          email: second,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        });
        expect(reassigned).toMatchObject({ success: { status: "completed" } });
        expect(await holderOf()).toEqual(await loginsOf(second));
      });

      test("is shared by two grants to the same address at once", async () => {
        const email = newAddress();
        const grant = {
          _tag: "grant" as const,
          email,
          selection: pack,
          recipientName: "Synthetic Recipient",
        };
        const results = await Promise.all([change(grant), change(grant)]);

        const logins = await loginsOf(email);
        expect(logins).toHaveLength(1);
        for (const result of results) {
          expect(result).toMatchObject({ success: { status: "completed" } });
          const { rows } = await database.pool.query(
            `select pass.holder_account_id as id, record.change->>'holderAccountId' as named
             from pass_purchases pass
             join pass_administration_changes record on record.pass_id = pass.id
             where pass.id = $1`,
            [Result.getOrThrow(result).passId]
          );
          expect(rows).toEqual([{ id: logins[0]?.id, named: logins[0]?.id }]);
        }
      });

      const unlimited = {
        tier: "open-space",
        startDate: day(40),
        coffee: false,
      };
      const reassignmentOf = (passId: string, holder: string) => ({
        _tag: "reassign",
        passId,
        expectedHolderAccountId: holder,
        expectedHolderVersion: 0,
        recipientName: "Synthetic Recipient",
      });

      /** Changes that give a pass to an address, all of which succeed. */
      const givingChanges = {
        "an Entry pack grant": async () => ({
          _tag: "grant",
          selection: pack,
          recipientName: "Synthetic Recipient",
        }),
        "an Unlimited grant": async () => ({
          _tag: "grant",
          selection: unlimited,
          recipientName: "Synthetic Recipient",
        }),
        "an Entry pack reassignment": async () => {
          const holder = await seedHolder();
          const { passId } = await seedPass(holder.id, {
            product: "entry-pack",
            from: 0,
            until: 50,
          });
          return reassignmentOf(passId, holder.id);
        },
        "an Unlimited reassignment": async () => {
          const holder = await seedHolder();
          return reassignmentOf(
            await grantUnlimited(holder.email, 5),
            holder.id
          );
        },
      };

      test.each(Object.entries(givingChanges))(
        "answers %s sent twice at once with the one change it made",
        async (_name, arrange) => {
          const email = newAddress();
          const request = {
            requestId: crypto.randomUUID(),
            reason: "Fixture change",
            change: { ...(await arrange()), email },
          };
          const send = () =>
            run(Effect.result(changePass(requestFor(request), "en-US")));
          const both = await overlapNewLogins(database.pool, () =>
            Promise.all([send(), send()])
          );

          for (const answer of [...both, await send()]) {
            expect(answer).toMatchObject({ success: { status: "completed" } });
          }
          const { rows } = await database.pool.query(
            `select pass.holder_account_id as id from pass_purchases pass
             join auth."user" login on login.id = pass.holder_account_id
             where login.email = $1`,
            [email]
          );
          expect(await loginsOf(email)).toHaveLength(1);
          expect(rows).toEqual(await loginsOf(email));
        }
      );
    });

    describe("what the record of a pass change says", () => {
      /** One request, which staff may repeat; each run answers its record. */
      const recordedChange = (
        input: (typeof passActionInputSchema.Encoded)["change"]
      ) => {
        const requestId = crypto.randomUUID();
        return async (at = Temporal.Now.instant()) =>
          (
            await run(
              Effect.gen(function* () {
                yield* TestClock.setTime(at.epochMilliseconds);
                return yield* storedActionOf(
                  `AdminPasses.changePass.${input._tag}`,
                  operator,
                  changePass(
                    requestFor({
                      requestId,
                      reason: "Fixture change",
                      change: input,
                    }),
                    "en-US"
                  )
                );
              }).pipe(Effect.provide(TestClock.layer()))
            )
          ).record;
      };
      const statusOf = async (passId: string) =>
        (
          await database.pool.query(
            "select status from pass_purchases where id = $1",
            [passId]
          )
        ).rows[0]?.status;

      const reassigning = async () => {
        const holder = await seedHolder();
        const recipient = await seedHolder();
        const passId = await grantUnlimited(holder.email, 5);
        const reassign = recordedChange({
          _tag: "reassign",
          passId,
          email: recipient.email,
          expectedHolderAccountId: holder.id,
          expectedHolderVersion: 0,
        });
        return { holder, recipient, passId, reassign };
      };
      const extending = async () => {
        const holder = await seedHolder();
        const passId = await grantUnlimited(holder.email, 5);
        const extend = recordedChange({
          _tag: "validity",
          passId,
          expectedValidUntil: day(35),
          lastDay: day(38),
          refundValue: 0,
        });
        return { passId, extend };
      };
      const granting = async () => {
        const holder = await seedHolder();
        const grant = recordedChange({
          _tag: "grant",
          email: holder.email,
          selection: { tier: "open-space", startDate: day(5), coffee: false },
        });
        return { holder, grant };
      };
      const passOf = async (passId: string) =>
        (
          await database.pool.query(
            `select holder_account_id as holder, valid_until::text as until
             from pass_purchases where id = $1`,
            [passId]
          )
        ).rows[0];
      /** How far the latest change of a pass got, as stored. */
      const storedChange = async (passId: string) =>
        (
          await database.pool.query(
            `select case when completed_at is not null then 'completed'
               when failed_at is not null then 'failed' else 'pending' end as status,
               coalesce((transfer_progress->>'rollingBack')::boolean, false)
                 or hold_rollback_at is not null as undoing
             from pass_administration_changes where pass_id = $1
             order by requested_at desc limit 1`,
            [passId]
          )
        ).rows[0];
      /** Matches an operation from its `count + 1`th use on. */
      const after = (count: number, wanted: DotyposOperation) => {
        let used = 0;
        return (operation: DotyposOperation) =>
          operation === wanted && ++used > count;
      };
      const grantedTo = async (holder: string) =>
        (
          await database.pool.query(
            "select id from pass_purchases where holder_account_id = $1",
            [holder]
          )
        ).rows[0].id;
      /** The request's time limit ends while Dotypos doesn't answer. */
      const cutShort = Effect.andThen(
        TestClock.adjust("16 seconds"),
        Effect.never
      );
      const undoing = { status: "pending", undoing: true };
      const underWay = { status: "pending", undoing: false };
      const failed = "failed: PassChangeFailed";

      test("cancelling a pass is pending until its bookings are cancelled", async () => {
        const { id } = await seedHolder();
        const { passId, attemptId } = await seedPass(id, {
          product: "entry-pack",
          from: -10,
          until: 50,
        });
        await claimEntry(passId, id, 3, "consumed");
        const cancel = recordedChange({
          _tag: "cancel",
          passId,
          expectedValidUntil: day(50),
          refundValue: 100_000,
          sendCancellationEmail: false,
        });

        bookingsCancel = false;
        // Access ended, and the reconciler keeps cancelling the booking.
        expect(await cancel()).toBe("pending");
        expect(await statusOf(passId)).toBe("cancelled");
        expect(await storedChange(passId)).toEqual(underWay);
        // Staff still make the refund in Nexi.
        const refund = await database.pool.query(
          `select refund_state, refund_target_value::int as target
           from payment_attempts where id = $1`,
          [attemptId]
        );
        expect(refund.rows).toEqual([
          { refund_state: "required", target: 100_000 },
        ]);
        expect(await cancel()).toBe("pending");
        bookingsCancel = true;
        expect(await cancel()).toBe("succeeded");
        expect(await cancel()).toBe("replayed");
      });

      test("a grant that loses one of its days failed, and stays failed", async () => {
        const holder = await seedHolder();
        const grantOnce = () =>
          recordedChange({
            _tag: "grant",
            email: holder.email,
            selection: { tier: "open-space", startDate: day(5), coffee: false },
          });
        const grant = grantOnce();
        let created = 0;
        refuses = (operation) =>
          operation === "createReservation" && ++created > 3;
        expect(await grant()).toBe("failed: PassChangeFailed");
        expect(created).toBeGreaterThan(3);
        refuses = () => false;
        expect(await grant()).toBe("failed: PassChangeFailed");

        const granted = grantOnce();
        expect(await granted()).toBe("succeeded");
        expect(await granted()).toBe("replayed");
      });

      test("shortening a pass is pending until its last days are released", async () => {
        const holder = await seedHolder();
        const passId = await grantUnlimited(holder.email, 70);
        const shorten = recordedChange({
          _tag: "validity",
          passId,
          expectedValidUntil: day(100),
          lastDay: day(96),
          refundValue: 0,
        });
        let released = 0;
        refuses = (operation) =>
          operation === "setReservationStatusIf" && ++released > 1;
        expect(await shorten()).toBe("pending");
        refuses = () => false;
        expect(await shorten()).toBe("succeeded");
        expect(await shorten()).toBe("replayed");
      });

      test("a reassignment waits for Dotypos, then is made once", async () => {
        const { holder, recipient, passId, reassign } = await reassigning();
        refuses = after(3, "reassignReservationCustomerIfMatches");
        expect(await reassign()).toBe("pending");
        expect(await storedChange(passId)).toEqual(underWay);
        expect((await passOf(passId)).holder).toBe(holder.id);
        refuses = () => false;
        expect(await reassign()).toBe("succeeded");
        expect((await passOf(passId)).holder).toBe(recipient.id);
        expect(await reassign()).toBe("replayed");
      });

      test("a reassignment one day's booking conflicts with is pending until it is undone", async () => {
        const { holder, passId, reassign } = await reassigning();
        reassignmentConflicts = after(
          3,
          "reassignReservationCustomerIfMatches"
        );
        expect(await reassign()).toBe("pending");
        expect(await storedChange(passId)).toEqual(undoing);
        reassignmentConflicts = () => false;
        expect(await reassign()).toBe(failed);
        expect((await storedChange(passId)).status).toBe("failed");
        expect((await passOf(passId)).holder).toBe(holder.id);
      });

      test.each([
        ["finished in time", 0],
        ["stopped waiting", 60],
      ])(
        "a reassignment the pass started during is pending until it is undone, when the request %s",
        async (_ends, seconds) => {
          const { holder, passId, reassign } = await reassigning();
          const start = Temporal.PlainDate.from(day(5))
            .toZonedDateTime("Europe/Prague")
            .toInstant();
          const lastDay = after(29, "reassignReservationCustomerIfMatches");
          meanwhile = (operation) =>
            lastDay(operation)
              ? TestClock.setTime(start.add({ seconds }).epochMilliseconds)
              : Effect.void;
          expect(await reassign(start.subtract({ seconds: 10 }))).toBe(
            "pending"
          );
          expect((await storedChange(passId)).status).toBe("pending");
          meanwhile = () => Effect.void;
          expect(await reassign(start)).toBe(failed);
          expect((await storedChange(passId)).status).toBe("failed");
          expect((await passOf(passId)).holder).toBe(holder.id);
        }
      );

      test("a reassignment refused once its days had moved is pending until it is undone", async () => {
        const { holder, recipient, passId, reassign } = await reassigning();
        const lastDay = after(29, "reassignReservationCustomerIfMatches");
        meanwhile = (operation) =>
          lastDay(operation)
            ? Effect.asVoid(
                Effect.promise(() =>
                  seedPass(recipient.id, {
                    product: "unlimited",
                    from: 10,
                    until: 40,
                  })
                )
              )
            : Effect.void;
        expect(await reassign()).toBe("pending");
        expect(await storedChange(passId)).toEqual(undoing);
        expect(await reassign()).toBe(failed);
        expect((await storedChange(passId)).status).toBe("failed");
        expect((await passOf(passId)).holder).toBe(holder.id);
      });

      test("an extension waits for Dotypos, then is made once", async () => {
        const { passId, extend } = await extending();
        refuses = after(1, "setReservationStatusIf");
        expect(await extend()).toBe("pending");
        expect(await storedChange(passId)).toEqual(underWay);
        expect((await passOf(passId)).until).toBe(day(35));
        refuses = () => false;
        expect(await extend()).toBe("succeeded");
        expect((await passOf(passId)).until).toBe(day(39));
        expect(await extend()).toBe("replayed");
      });

      test("an extension that loses a new day is pending until the others are released", async () => {
        const { passId, extend } = await extending();
        const lost = after(1, "createReservation");
        refuses = (operation) =>
          lost(operation) || operation === "setReservationStatusIf";
        expect(await extend()).toBe("pending");
        expect(await storedChange(passId)).toEqual(undoing);
        expect(await extend()).toBe("pending");
        refuses = () => false;
        expect(await extend()).toBe(failed);
        expect((await storedChange(passId)).status).toBe("failed");
        expect((await passOf(passId)).until).toBe(day(35));
      });

      test("an extension being undone is pending when the request stops waiting for it", async () => {
        const { passId, extend } = await extending();
        refuses = after(1, "createReservation");
        meanwhile = (operation) =>
          operation === "setReservationStatusIf" ? cutShort : Effect.void;
        expect(await extend()).toBe("pending");
        expect(await storedChange(passId)).toEqual(undoing);
      });

      test("an extension refused once its days were booked is pending until they are released", async () => {
        const { passId, extend } = await extending();
        const lastDay = after(3, "setReservationStatusIf");
        // The pass is withdrawn during the last booking; releasing them fails.
        refuses = after(4, "setReservationStatusIf");
        meanwhile = (operation) =>
          lastDay(operation)
            ? Effect.asVoid(
                Effect.promise(() =>
                  database.pool.query(
                    "update pass_purchases set status = 'withdrawn' where id = $1",
                    [passId]
                  )
                )
              )
            : Effect.void;
        expect(await extend()).toBe("pending");
        expect(await storedChange(passId)).toEqual(undoing);
        refuses = () => false;
        meanwhile = () => Effect.void;
        expect(await extend()).toBe(failed);
        expect((await storedChange(passId)).status).toBe("failed");
        expect((await passOf(passId)).until).toBe(day(35));
      });

      test("a grant that loses a day is pending until the others are released", async () => {
        const { holder, grant } = await granting();
        const lost = after(3, "createReservation");
        refuses = (operation) =>
          lost(operation) || operation === "setReservationStatusIf";
        expect(await grant()).toBe("pending");
        const passId = await grantedTo(holder.id);
        expect(await storedChange(passId)).toEqual(undoing);
        expect(await statusOf(passId)).toBe("pending_payment");
        refuses = () => false;
        expect(await grant()).toBe(failed);
        expect(await statusOf(passId)).toBe("void");
      });

      test("a grant whose days are held is pending until they are confirmed or expire", async () => {
        const confirmed = await granting();
        refuses = (operation) => operation === "setReservationStatusIf";
        expect(await confirmed.grant()).toBe("pending");
        refuses = () => false;
        expect(await confirmed.grant()).toBe("succeeded");
        expect(await confirmed.grant()).toBe("replayed");

        const expired = await granting();
        refuses = (operation) => operation === "setReservationStatusIf";
        expect(await expired.grant()).toBe("pending");
        const tomorrow = Temporal.Now.instant().add({ hours: 24 });
        expect(await expired.grant(tomorrow)).toBe("pending");
        refuses = () => false;
        expect(await expired.grant(tomorrow)).toBe(failed);
      });

      test("cancelling an Unlimited pass is pending until its days are released", async () => {
        const holder = await seedHolder();
        const passId = await grantUnlimited(holder.email, 5);
        const cancel = recordedChange({
          _tag: "cancel",
          passId,
          expectedValidUntil: day(35),
          refundValue: 0,
          sendCancellationEmail: false,
        });
        refuses = after(1, "setReservationStatusIf");
        expect(await cancel()).toBe("pending");
        expect(await statusOf(passId)).toBe("cancelled");
        expect(await storedChange(passId)).toEqual(underWay);
        refuses = () => false;
        expect(await cancel()).toBe("succeeded");
        expect(await cancel()).toBe("replayed");
      });

      /** Waits until a refused day of the pass is saved as lost. */
      const lostDaySaved = (passId: () => Promise<string>) =>
        Effect.promise(async () => {
          const id = await passId();
          for (;;) {
            const { rows } = await database.pool.query(
              `select 1 from workspace_reservations
               where pass_id = $1 and reservation_state = 'hold_expired'`,
              [id]
            );
            if (rows.length > 0) return;
            await Bun.sleep(20);
          }
        });

      test.each(["extension", "grant"] as const)(
        "a change that lost a day is pending when the time limit ends before the undo starts: %s",
        async (kind) => {
          const { change, passId } =
            kind === "extension"
              ? await extending().then(({ extend, passId }) => ({
                  change: extend,
                  passId: async () => passId,
                }))
              : await granting().then(({ grant, holder }) => ({
                  change: grant,
                  passId: () => grantedTo(holder.id),
                }));
          // Days are booked in pairs: one is refused, the other's answer is lost.
          let asked = 0;
          refuses = (operation) =>
            operation === "createReservation" && ++asked === 3;
          let booked = 0;
          answering = (operation) =>
            operation === "createReservation" && ++booked === 3
              ? Effect.andThen(lostDaySaved(passId), cutShort)
              : Effect.void;
          expect(await change()).toBe("pending");
          expect(await storedChange(await passId())).toEqual(underWay);
          answering = () => Effect.void;
          expect(await change()).toBe(failed);
          expect((await storedChange(await passId())).status).toBe("failed");
        }
      );

      test("a grant whose hold ended is pending while Dotypos is slow, then failed", async () => {
        const { holder, grant } = await granting();
        const unclear = after(3, "createReservation");
        let answered = false;
        answering = (operation) => {
          if (answered || !unclear(operation)) return Effect.void;
          answered = true;
          return Effect.fail(
            new DotyposUncertain({ operation, reason: "timeout" })
          );
        };
        expect(await grant()).toBe("pending");
        const passId = await grantedTo(holder.id);
        const later = Temporal.Now.instant().add({ minutes: 11 });
        meanwhile = (operation) =>
          operation === "listReservations" ? cutShort : Effect.void;
        expect(await grant(later)).toBe("pending");
        expect((await storedChange(passId)).status).toBe("pending");
        meanwhile = () => Effect.void;
        expect(await grant(later.add({ minutes: 1 }))).toBe(failed);
        expect(await statusOf(passId)).toBe("void");
      });

      test.each([
        ["completed", "succeeded"],
        ["failed", "failed: PassChangeFailed"],
      ])(
        "a change that %s while the request gave up on it says so",
        async (settled, recorded) => {
          const { passId, reassign } = await reassigning();
          const settle = Effect.promise(() =>
            database.pool.query(
              `update pass_administration_changes set ${settled}_at = now()
               where pass_id = $1 and completed_at is null and failed_at is null`,
              [passId]
            )
          );
          meanwhile = (operation) =>
            operation === "reassignReservationCustomerIfMatches"
              ? Effect.andThen(settle, cutShort)
              : Effect.void;
          expect(await reassign()).toBe(recorded);
        }
      );

      test("an Entry pack is granted, extended and reassigned at once, its gift email sent later", async () => {
        const holder = await seedHolder();
        const recipient = await seedHolder();
        const grant = recordedChange({
          _tag: "grant",
          email: holder.email,
          selection: { kind: "entry-pack", tier: "open-space", size: 5 },
        });
        expect(await grant()).toBe("succeeded");
        const gifts = await database.pool.query(
          `select attempts from entry_pack_gift_invitations
           where holder_account_id = $1`,
          [holder.id]
        );
        expect(gifts.rows).toMatchObject([{ attempts: 0 }]);
        expect(await grant()).toBe("replayed");

        const { passId } = await seedPass(holder.id, {
          product: "entry-pack",
          from: 0,
          until: 50,
        });
        for (const input of [
          {
            _tag: "validity",
            expectedValidUntil: day(50),
            lastDay: day(60),
            refundValue: 0,
          },
          {
            _tag: "reassign",
            email: recipient.email,
            expectedHolderAccountId: holder.id,
            expectedHolderVersion: 0,
          },
        ] as const) {
          const change = recordedChange({ passId, ...input });
          expect(await change()).toBe("succeeded");
          expect((await storedChange(passId)).status).toBe("completed");
          expect(await change()).toBe("replayed");
        }
      });

      test("a refused change failed", async () => {
        const { id } = await seedHolder();
        const { passId } = await seedPass(id, {
          product: "entry-pack",
          from: 0,
          until: 90,
        });
        const outdated = recordedChange({
          _tag: "validity",
          passId,
          expectedValidUntil: day(80),
          lastDay: day(70),
          refundValue: 0,
        });
        expect(await outdated()).toBe("failed: PassChangeRefused");
      });
    });

    test("an ended Unlimited pass has no last day to offer", async () => {
      const { id } = await seedHolder();
      const ended = await seedPass(id, {
        product: "unlimited",
        from: -40,
        until: -10,
      });
      expect((await offered(ended.passId)).validityRange).toBeNull();
      const pack = await seedPass(id, {
        product: "entry-pack",
        from: -40,
        until: -10,
      });
      expect((await offered(pack.passId)).validityRange).toEqual({
        earliest: day(0),
        latest: null,
      });
    });

    test("an Entry pack with a booking held for payment can't be cancelled yet", async () => {
      const { id } = await seedHolder();
      const { passId } = await seedPass(id, {
        product: "entry-pack",
        from: -10,
        until: 50,
      });
      await claimEntry(passId, id, 3, "reserved");
      expect((await offered(passId)).refusals).toEqual({
        validity: null,
        reassign: "first-use",
        cancel: "pending-claims",
      });
      expect(
        await change({
          _tag: "cancel",
          passId,
          expectedValidUntil: day(50),
          refundValue: 0,
          sendCancellationEmail: false,
        })
      ).toMatchObject(refusalOf("pending-claims"));
    });
  }
);
