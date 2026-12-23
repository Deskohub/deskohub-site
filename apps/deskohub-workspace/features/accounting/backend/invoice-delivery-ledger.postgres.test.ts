import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Effect } from "effect";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { InvoiceCancellationRepository } from "./invoice-cancellation.repository";
import { makeInvoiceCancellationTestKit } from "./invoice-cancellation.test-utils";
import { InvoiceEmailDeliveryRepository } from "./invoice-email-delivery.repository";

// Cancellations pin their invoices, which suites sharing the configured
// database delete, so the suite owns its database.
const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "invoice_delivery_ledger"
);
afterAll(() => testDatabase?.close());
const kit = testDatabase ? makeInvoiceCancellationTestKit(testDatabase) : null;
const requireKit = () => requireTestDatabase(kit);

const audience = "internal";
const acceptedAt = Temporal.Instant.from("2026-06-01T10:05:00Z");

/** One ledger as its repository offers it, for the internal audience. */
interface LedgerUnderTest {
  readonly table: string;
  /** An invoice whose delivery may be claimed and never was. */
  readonly newDelivery: () => Promise<InvoiceId>;
  readonly claim: (invoiceId: InvoiceId) => Promise<number | null>;
  readonly accept: (invoiceId: InvoiceId, attempt: number) => Promise<void>;
  readonly fail: (invoiceId: InvoiceId, attempt: number) => Promise<void>;
}

const issueInvoice = async () => {
  const actor = await requireKit().makeActor(`ledger-${crypto.randomUUID()}`);
  return { actor, invoice: await requireKit().issueManualInvoice(actor) };
};

const accepted = (invoiceId: InvoiceId, attemptNumber: number) => ({
  invoiceId,
  audience,
  attemptNumber,
  providerDeliveryId: EmailDeliveryIdSchema.make(`email-${attemptNumber}`),
  acceptedAt,
});
const failed = (invoiceId: InvoiceId, attemptNumber: number) => ({
  invoiceId,
  audience,
  attemptNumber,
  failureCode: "email_send_failed" as const,
});

const invoiceEmails: LedgerUnderTest = {
  table: "invoice_email_deliveries",
  newDelivery: async () => (await issueInvoice()).invoice.id,
  claim: async (invoiceId) => {
    const claim = await requireKit().run(
      Effect.flatMap(InvoiceEmailDeliveryRepository, (deliveries) =>
        deliveries.claim({ invoiceId, audience })
      )
    );
    assert(claim !== "cancelled");
    return claim?.attemptNumber ?? null;
  },
  accept: (invoiceId, attempt) =>
    requireKit().run(
      Effect.flatMap(InvoiceEmailDeliveryRepository, (deliveries) =>
        deliveries.markAccepted(accepted(invoiceId, attempt))
      )
    ),
  fail: (invoiceId, attempt) =>
    requireKit().run(
      Effect.flatMap(InvoiceEmailDeliveryRepository, (deliveries) =>
        deliveries.markFailed(failed(invoiceId, attempt))
      )
    ),
};

const cancellationNotices: LedgerUnderTest = {
  table: "invoice_cancellation_notice_deliveries",
  newDelivery: async () => {
    const { actor, invoice } = await issueInvoice();
    await requireKit().run(
      requireKit().cancel({ invoiceId: invoice.id, actor })
    );
    // Recording the cancellation claims the notice; start before that claim.
    await requireKit().query(
      "delete from invoice_cancellation_notice_deliveries where invoice_id = $1",
      [invoice.id]
    );
    return invoice.id;
  },
  claim: async (invoiceId) => {
    const claim = await requireKit().run(
      Effect.flatMap(InvoiceCancellationRepository, (cancellations) =>
        cancellations.claimNotice({ invoiceId, audience })
      )
    );
    return claim?.attemptNumber ?? null;
  },
  accept: (invoiceId, attempt) =>
    requireKit().run(
      Effect.flatMap(InvoiceCancellationRepository, (cancellations) =>
        cancellations.markNoticeAccepted(accepted(invoiceId, attempt))
      )
    ),
  fail: (invoiceId, attempt) =>
    requireKit().run(
      Effect.flatMap(InvoiceCancellationRepository, (cancellations) =>
        cancellations.markNoticeFailed(failed(invoiceId, attempt))
      )
    ),
};

describe.skipIf(!testDatabase).each([
  ["invoice emails", invoiceEmails],
  ["cancellation notices", cancellationNotices],
] as const)("the delivery ledger of %s", (_, ledger) => {
  const read = async (invoiceId: InvoiceId) => {
    const [row] = await requireKit().query<{
      state: string;
      attempt_count: number;
      provider_delivery_id: string | null;
      failure_code: string | null;
      accepted_at_matches: boolean | null;
    }>(
      `select state, attempt_count, provider_delivery_id, failure_code,
              accepted_at = $3 as accepted_at_matches
       from ${ledger.table} where invoice_id = $1 and audience = $2`,
      [invoiceId, audience, acceptedAt.toString()]
    );
    return row;
  };
  const age = (invoiceId: InvoiceId, seconds: number) =>
    requireKit().query(
      `update ${ledger.table}
       set updated_at = updated_at - make_interval(secs => $2)
       where invoice_id = $1`,
      [invoiceId, seconds]
    );
  /** The attempts that eight workers claiming at once were given. */
  const claimAtOnce = async (invoiceId: InvoiceId) =>
    (
      await Promise.all(
        Array.from({ length: 8 }, () => ledger.claim(invoiceId))
      )
    ).filter((attempt) => attempt !== null);

  test("gives one of several workers each new, failed or expired delivery", async () => {
    const invoiceId = await ledger.newDelivery();

    expect(await claimAtOnce(invoiceId)).toEqual([1]);
    await ledger.fail(invoiceId, 1);
    expect(await claimAtOnce(invoiceId)).toEqual([2]);
    await age(invoiceId, 90);
    expect(await claimAtOnce(invoiceId)).toEqual([3]);
  });

  test("never gives out an accepted delivery again, however old", async () => {
    const invoiceId = await ledger.newDelivery();
    await ledger.claim(invoiceId);
    await ledger.accept(invoiceId, 1);
    await age(invoiceId, 60 * 60 * 24 * 30);

    expect(await claimAtOnce(invoiceId)).toEqual([]);
    expect(await read(invoiceId)).toEqual({
      state: "accepted",
      attempt_count: 1,
      provider_delivery_id: "email-1",
      failure_code: null,
      accepted_at_matches: true,
    });
  });

  test("keeps a claim until its one-minute lease ends, then lets it be retried", async () => {
    const invoiceId = await ledger.newDelivery();
    await ledger.claim(invoiceId);
    await age(invoiceId, 30);
    expect(await ledger.claim(invoiceId)).toBeNull();
    await age(invoiceId, 40);

    expect(await ledger.claim(invoiceId)).toBe(2);
  });

  test("a late failure of a superseded attempt neither releases nor settles the newer claim", async () => {
    const invoiceId = await ledger.newDelivery();
    await ledger.claim(invoiceId);
    await age(invoiceId, 90);
    await ledger.claim(invoiceId);

    await ledger.fail(invoiceId, 1);

    expect(await ledger.claim(invoiceId)).toBeNull();
    await ledger.accept(invoiceId, 2);
    await ledger.fail(invoiceId, 1);
    expect(await read(invoiceId)).toMatchObject({
      state: "accepted",
      attempt_count: 2,
      provider_delivery_id: "email-2",
    });
  });

  test("a late acceptance of a superseded attempt is recorded and leaves the newer claim to its holder", async () => {
    const invoiceId = await ledger.newDelivery();
    await ledger.claim(invoiceId);
    await age(invoiceId, 90);
    await ledger.claim(invoiceId);

    await ledger.accept(invoiceId, 1);

    expect(await read(invoiceId)).toEqual({
      state: "processing",
      attempt_count: 2,
      provider_delivery_id: null,
      failure_code: null,
      accepted_at_matches: true,
    });
    expect(await ledger.claim(invoiceId)).toBeNull();
    await ledger.fail(invoiceId, 2);
    expect(await ledger.claim(invoiceId)).toBe(3);
  });
});
