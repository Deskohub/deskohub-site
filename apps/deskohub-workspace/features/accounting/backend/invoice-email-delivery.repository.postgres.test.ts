import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  type InvoiceEmailDeliveryAudience,
  wasInvoiceSentTo,
} from "@/features/accounting/invoice-email-delivery";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type IInvoiceEmailDeliveryRepository,
  InvoiceEmailDeliveryRepository,
} from "./invoice-email-delivery.repository";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const runRepository = <A, E>(
  operation: (
    repository: IInvoiceEmailDeliveryRepository
  ) => Effect.Effect<A, E>
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* InvoiceEmailDeliveryRepository;
      return yield* operation(repository);
    }).pipe(
      Effect.provide(
        InvoiceEmailDeliveryRepository.Default.pipe(
          Layer.provide(
            Layer.succeed(
              WorkspaceDatabase,
              WorkspaceDatabase.make(requireTestDatabase(testDatabase).db)
            )
          )
        )
      )
    )
  );

// A manual invoice row carries no reservation reference; the encrypted
// document is opaque to delivery claims.
const insertInvoice = async () => {
  const sequence = 100_000 + Math.floor(Math.random() * 2_000_000_000);
  const result = await requireTestDatabase(testDatabase).pool.query<{
    id: string;
  }>(
    `insert into invoices
       (dotypos_customer_id, invoice_number, numbering_year, numbering_sequence,
        key_id, encrypted_document, issued_at)
     values ('delivery-claim-customer', $1, 2026, $2, 'K202608', '\\x00', '2026-06-01T10:00:00Z')
     returning id`,
    [`WS-FV-TEST-${crypto.randomUUID()}`, sequence]
  );
  const firstRow = result.rows[0];
  assert(firstRow !== undefined);
  return invoiceIdSchema.make(firstRow.id);
};

const readDelivery = async (
  invoiceId: string,
  audience: InvoiceEmailDeliveryAudience
) => {
  const result = await requireTestDatabase(testDatabase).pool.query<{
    state: string;
    attempt_count: number;
  }>(
    `select state, attempt_count from invoice_email_deliveries
     where invoice_id = $1 and audience = $2`,
    [invoiceId, audience]
  );
  return result.rows[0];
};

// Ages a delivery as if its worker had gone quiet for that many seconds.
const ageDelivery = async (
  invoiceId: string,
  audience: InvoiceEmailDeliveryAudience,
  seconds: number
) => {
  await requireTestDatabase(testDatabase).pool.query(
    `update invoice_email_deliveries
     set updated_at = updated_at - make_interval(secs => $3)
     where invoice_id = $1 and audience = $2`,
    [invoiceId, audience, seconds]
  );
};

const expireLease = (
  invoiceId: string,
  audience: InvoiceEmailDeliveryAudience
) => ageDelivery(invoiceId, audience, 60 * 60);

const acceptedAt = Temporal.Instant.from("2026-06-01T10:05:00Z");

describe.skipIf(!testDatabase)(
  "InvoiceEmailDeliveryRepository on disposable Postgres",
  () => {
    test("claims a new or failed delivery but not an accepted or in-flight one", async () => {
      const invoiceId = await insertInvoice();
      const claim = (repository: IInvoiceEmailDeliveryRepository) =>
        repository.claim({
          invoiceId,
          audience: "customer",
        });

      const outcomes = await runRepository((repository) =>
        Effect.gen(function* () {
          const first = yield* claim(repository);
          const whileProcessing = yield* claim(repository);
          yield* repository.markFailed({
            invoiceId,
            audience: "customer",
            attemptNumber: 1,
            failureCode: "email_send_failed",
          });
          const afterFailure = yield* claim(repository);
          yield* repository.markAccepted({
            invoiceId,
            audience: "customer",
            attemptNumber: 2,
            providerDeliveryId: EmailDeliveryIdSchema.make("email-1"),
            acceptedAt,
          });
          const afterAcceptance = yield* claim(repository);
          return { first, whileProcessing, afterFailure, afterAcceptance };
        })
      );

      expect(outcomes).toEqual({
        first: { attemptNumber: 1, resend: false },
        whileProcessing: null,
        afterFailure: { attemptNumber: 2, resend: false },
        afterAcceptance: null,
      });
      expect(await readDelivery(invoiceId, "customer")).toEqual({
        state: "accepted",
        attempt_count: 2,
      });
    });

    test("delivers both audiences of one invoice independently", async () => {
      const invoiceId = await insertInvoice();

      const claims = await Promise.all(
        Array.from({ length: 10 }, () =>
          runRepository((repository) =>
            repository.claim({
              invoiceId,
              audience: "customer",
            })
          )
        )
      );
      const outcomes = await runRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.markAccepted({
            invoiceId,
            audience: "customer",
            attemptNumber: 1,
            providerDeliveryId: EmailDeliveryIdSchema.make("customer-email"),
            acceptedAt,
          });
          const customerAfterAcceptance = yield* repository.claim({
            invoiceId,
            audience: "customer",
          });
          const internal = yield* repository.claim({
            invoiceId,
            audience: "internal",
          });
          yield* repository.markFailed({
            invoiceId,
            audience: "internal",
            attemptNumber: 1,
            failureCode: "email_send_failed",
          });
          const internalRetry = yield* repository.claim({
            invoiceId,
            audience: "internal",
          });
          yield* repository.markAccepted({
            invoiceId,
            audience: "internal",
            attemptNumber: 2,
            providerDeliveryId: EmailDeliveryIdSchema.make("internal-email"),
            acceptedAt,
          });
          return { customerAfterAcceptance, internal, internalRetry };
        })
      );

      expect(claims.filter((claim) => claim !== null)).toEqual([
        { attemptNumber: 1, resend: false },
      ]);
      expect(outcomes).toEqual({
        customerAfterAcceptance: null,
        internal: { attemptNumber: 1, resend: false },
        internalRetry: { attemptNumber: 2, resend: false },
      });
      const rows = await requireTestDatabase(testDatabase).pool.query<{
        audience: InvoiceEmailDeliveryAudience;
        state: string;
        attempt_count: number;
      }>(
        `select audience, state, attempt_count from invoice_email_deliveries
         where invoice_id = $1 order by audience`,
        [invoiceId]
      );
      expect(rows.rows).toEqual([
        { audience: "customer", state: "accepted", attempt_count: 1 },
        { audience: "internal", state: "accepted", attempt_count: 2 },
      ]);
    });

    test("reclaims a stale processing delivery as the next attempt", async () => {
      const invoiceId = await insertInvoice();

      const outcomes = await runRepository((repository) =>
        Effect.gen(function* () {
          const first = yield* repository.claim({
            invoiceId,
            audience: "internal",
          });
          yield* Effect.promise(() => expireLease(invoiceId, "internal"));
          const stale = yield* repository.claim({
            invoiceId,
            audience: "internal",
          });
          return { first, stale };
        })
      );

      expect(outcomes).toEqual({
        first: { attemptNumber: 1, resend: false },
        stale: { attemptNumber: 2, resend: false },
      });
    });

    test("an explicit resend reclaims an accepted customer delivery", async () => {
      const invoiceId = await insertInvoice();

      const outcomes = await runRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.claim({ invoiceId, audience: "customer" });
          yield* repository.markAccepted({
            invoiceId,
            audience: "customer",
            attemptNumber: 1,
            providerDeliveryId: EmailDeliveryIdSchema.make("email-1"),
            acceptedAt,
          });
          const resend = yield* repository.claimResend({ invoiceId });
          const whileResending = yield* repository.claimResend({ invoiceId });
          yield* Effect.promise(() => expireLease(invoiceId, "customer"));
          const staleResend = yield* repository.claimResend({ invoiceId });
          return { resend, whileResending, staleResend };
        })
      );

      // A stale resend keeps its attempt number, so the retried send reuses
      // the provider idempotency key derived from it.
      expect(outcomes).toEqual({
        resend: { attemptNumber: 2, resend: true },
        whileResending: null,
        staleResend: { attemptNumber: 2, resend: true },
      });
      expect(await readDelivery(invoiceId, "customer")).toEqual({
        state: "processing",
        attempt_count: 2,
      });
    });

    test("ignores terminal updates from a superseded attempt", async () => {
      const invoiceId = await insertInvoice();

      await runRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.claim({ invoiceId, audience: "customer" });
          yield* Effect.promise(() => expireLease(invoiceId, "customer"));
          yield* repository.claim({ invoiceId, audience: "customer" });
          yield* repository.markAccepted({
            invoiceId,
            audience: "customer",
            attemptNumber: 1,
            providerDeliveryId: EmailDeliveryIdSchema.make("email-1"),
            acceptedAt,
          });
          yield* repository.markFailed({
            invoiceId,
            audience: "customer",
            attemptNumber: 1,
            failureCode: "email_send_failed",
          });
        })
      );

      expect(await readDelivery(invoiceId, "customer")).toEqual({
        state: "processing",
        attempt_count: 2,
      });
    });

    test("reports each requested invoice with missing audiences defaulted", async () => {
      const [undelivered, accepted, failed] = await Promise.all([
        insertInvoice(),
        insertInvoice(),
        insertInvoice(),
      ]);

      const statuses = await runRepository((repository) =>
        Effect.gen(function* () {
          for (const audience of ["customer", "internal"] as const) {
            yield* repository.claim({ invoiceId: accepted, audience });
            yield* repository.markAccepted({
              invoiceId: accepted,
              audience,
              attemptNumber: 1,
              providerDeliveryId: EmailDeliveryIdSchema.make(
                `${audience}-email`
              ),
              acceptedAt,
            });
          }
          yield* repository.claim({ invoiceId: failed, audience: "customer" });
          yield* repository.markFailed({
            invoiceId: failed,
            audience: "customer",
            attemptNumber: 1,
            failureCode: "pdf_render_failed",
          });
          return yield* repository.status([undelivered, accepted, failed]);
        })
      );

      expect(Object.fromEntries(statuses)).toEqual({
        [undelivered]: {
          customer: "missing",
          internal: "missing",
          needsAttention: true,
          sentTo: [],
        },
        [accepted]: {
          customer: "accepted",
          internal: "accepted",
          needsAttention: false,
          sentTo: ["customer", "internal"],
        },
        [failed]: {
          customer: "failed",
          internal: "missing",
          needsAttention: true,
          sentTo: [],
        },
      });
      expect(
        await runRepository((repository) => repository.status([]))
      ).toEqual(new Map());
    });

    test("flags a processing delivery once its one-minute lease lets a claim reclaim it", async () => {
      const invoiceId = await insertInvoice();

      const outcomes = await runRepository((repository) =>
        Effect.gen(function* () {
          for (const audience of ["customer", "internal"] as const) {
            yield* repository.claim({ invoiceId, audience });
          }
          yield* Effect.promise(() => ageDelivery(invoiceId, "internal", 30));
          const inFlight = yield* repository.status([invoiceId]);
          const inFlightClaim = yield* repository.claim({
            invoiceId,
            audience: "internal",
          });
          yield* Effect.promise(() => ageDelivery(invoiceId, "internal", 60));
          const stale = yield* repository.status([invoiceId]);
          const staleClaim = yield* repository.claim({
            invoiceId,
            audience: "internal",
          });
          return {
            inFlight: inFlight.get(invoiceId),
            inFlightClaim,
            stale: stale.get(invoiceId),
            staleClaim,
          };
        })
      );

      expect(outcomes).toEqual({
        inFlight: {
          customer: "processing",
          internal: "processing",
          needsAttention: false,
          sentTo: [],
        },
        inFlightClaim: null,
        stale: {
          customer: "processing",
          internal: "processing",
          needsAttention: true,
          sentTo: [],
        },
        staleClaim: { attemptNumber: 2, resend: false },
      });
    });

    test("keeps an invoice sent once a resend fails and a retry reclaims it", async () => {
      const invoiceId = await insertInvoice();

      const summaries = await runRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.claim({ invoiceId, audience: "customer" });
          yield* repository.markAccepted({
            invoiceId,
            audience: "customer",
            attemptNumber: 1,
            providerDeliveryId: EmailDeliveryIdSchema.make("email-sent"),
            acceptedAt,
          });
          const resend = yield* repository.claimResend({ invoiceId });
          assert(resend !== null && resend !== "cancelled");
          yield* repository.markFailed({
            invoiceId,
            audience: "customer",
            ...resend,
            failureCode: "email_send_failed",
          });
          const afterFailure = yield* repository.status([invoiceId]);
          const retry = yield* repository.claim({
            invoiceId,
            audience: "customer",
          });
          const whileRetrying = yield* repository.status([invoiceId]);
          return {
            resend,
            retry,
            afterFailure: afterFailure.get(invoiceId),
            whileRetrying: whileRetrying.get(invoiceId),
          };
        })
      );

      // The retry is another attempt at the same resend.
      expect(summaries.retry).toEqual(summaries.resend);
      expect(summaries.resend).toEqual({ attemptNumber: 2, resend: true });
      expect(summaries.afterFailure).toMatchObject({
        customer: "failed",
        sentTo: ["customer"],
      });
      expect(summaries.whileRetrying).toMatchObject({
        customer: "processing",
        sentTo: ["customer"],
      });
      assert(summaries.whileRetrying !== undefined);
      expect(wasInvoiceSentTo(summaries.whileRetrying, "customer")).toBe(true);
      expect(wasInvoiceSentTo(summaries.whileRetrying, "internal")).toBe(false);
    });

    test("records an acceptance that arrives after another attempt took over", async () => {
      const invoiceId = await insertInvoice();

      const summary = await runRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.claim({ invoiceId, audience: "customer" });
          yield* Effect.promise(() => expireLease(invoiceId, "customer"));
          const takeover = yield* repository.claim({
            invoiceId,
            audience: "customer",
          });
          yield* repository.markAccepted({
            invoiceId,
            audience: "customer",
            attemptNumber: 1,
            providerDeliveryId: EmailDeliveryIdSchema.make("superseded-send"),
            acceptedAt,
          });
          return { takeover, status: yield* repository.status([invoiceId]) };
        })
      );

      expect(summary.takeover).toEqual({ attemptNumber: 2, resend: false });
      expect(summary.status.get(invoiceId)).toMatchObject({
        customer: "processing",
        sentTo: ["customer"],
      });
      expect(await readDelivery(invoiceId, "customer")).toEqual({
        state: "processing",
        attempt_count: 2,
      });
    });

    test("settles the original once the newer claim on it fails after a late acceptance", async () => {
      const invoiceId = await insertInvoice();
      const delivery = { invoiceId, audience: "customer" } as const;

      const afterwards = await runRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.claim(delivery);
          yield* Effect.promise(() => expireLease(invoiceId, "customer"));
          yield* repository.claim(delivery);
          yield* repository.markAccepted({
            ...delivery,
            attemptNumber: 1,
            resend: false,
            providerDeliveryId: EmailDeliveryIdSchema.make("late-original"),
            acceptedAt,
          });
          yield* repository.markFailed({
            ...delivery,
            attemptNumber: 2,
            resend: false,
            failureCode: "email_send_failed",
          });
          return yield* repository.claim(delivery);
        })
      );

      expect(afterwards).toBeNull();
      expect(await readDelivery(invoiceId, "customer")).toEqual({
        state: "accepted",
        attempt_count: 2,
      });
    });

    test("leaves a resend that the previous release claimed to its holder when the original is accepted late", async () => {
      const invoiceId = await insertInvoice();
      const delivery = { invoiceId, audience: "customer" } as const;

      await runRepository((repository) =>
        Effect.gen(function* () {
          yield* repository.claim(delivery);
          // That release marked no claim; its resend failed as attempt 2.
          yield* Effect.promise(() =>
            requireTestDatabase(testDatabase).pool.query(
              `update invoice_email_deliveries
               set state = 'failed', failure_code = 'email_send_failed', attempt_count = 2
               where invoice_id = $1`,
              [invoiceId]
            )
          );
          yield* repository.markAccepted({
            ...delivery,
            attemptNumber: 1,
            resend: false,
            providerDeliveryId: EmailDeliveryIdSchema.make("late-original"),
            acceptedAt,
          });
        })
      );

      expect(await readDelivery(invoiceId, "customer")).toEqual({
        state: "failed",
        attempt_count: 2,
      });
    });
  }
);
