import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposCustomer,
  DotyposCustomerIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { EmailConfigTag, EmailServiceTag } from "@deskohub/email";
import { makeEmailProviderFake } from "@deskohub/email/testing";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationInvoiceCreateInput,
  type AdministrationOperationReference,
  administrationInputParseOptions,
} from "@deskohub/workspace-admin-api";
import { storedActionOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { Effect, Layer, Schema } from "effect";
import type { InvoiceEmailDeliveryAudience } from "@/features/accounting/invoice-email-delivery";
import { ReservationAdministrationService } from "@/features/administration/reservation-administration.service";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { InvoiceCancellationService } from "../backend/invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "../backend/invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "../backend/invoice-cancellation-notices";
import { InvoiceEmailDeliveryService } from "../backend/invoice-email-delivery.service";
import { InvoiceAdministrationService } from "./invoice-administration.service";
import { ManualInvoiceCreationRequests } from "./manual-invoice-creation-requests.service";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "invoice_administration_records"
);
afterAll(() => testDatabase?.close());

const notDelivered = "failed: InvoiceEmailNotDelivered";

/**
 * One manual invoice that staff change through the real services and records.
 * Only Dotypos and the email provider are faked.
 */
const setUp = async () => {
  const database = requireTestDatabase(testDatabase);
  const kit = makeInvoiceCancellationTestKit(database);
  const actor = {
    ...(await kit.makeActor("invoice-records")),
    source: "admin-ui",
  } as const;
  const customerId = `invoice-records-${crypto.randomUUID()}`;
  const customer: DotyposCustomer = {
    id: DotyposCustomerIdSchema.make(customerId),
    _cloudId: DotyposCloudIdSchema.make("cloud-1"),
    points: null,
    flags: "0",
    display: true,
    deleted: false,
  };
  const invoiceId = crypto.randomUUID();
  const input = Schema.decodeUnknownSync(
    AdministrationInvoiceCreateInput,
    administrationInputParseOptions
  )({
    invoiceId,
    customer: {
      kind: "existing",
      customerId,
      details: {
        kind: "person",
        email: testEmailAddress("invoice-records"),
        firstName: "Synthetic",
        lastName: "Customer",
        address: {
          line1: "Test street 1",
          city: "Prague",
          postalCode: "100 00",
          country: "CZ",
        },
      },
    },
    locale: "cs-CZ",
    serviceDate: "2026-08-18",
    payment: { status: "due", date: "2026-09-01" },
    currency: "CZK",
    lines: [{ description: "Space rental", price: "1000" }],
  });

  const provider = makeEmailProviderFake();
  const refuse = (...audiences: InvoiceEmailDeliveryAudience[]) =>
    provider.respondWith((key) =>
      audiences.some((audience) => key.includes(`-${audience}-`))
        ? "refuse"
        : "accept"
    );
  const repositories = kit.layer();
  const mail = EmailServiceTag.Default.pipe(
    Layer.provideMerge(
      Layer.merge(
        provider.layer,
        Layer.succeed(EmailConfigTag, {
          defaultFrom: { email: testEmailAddress("workspace") },
        })
      )
    )
  );
  const notices = InvoiceCancellationNotices.Default.pipe(
    Layer.provide(Layer.merge(repositories, mail))
  );
  const layer = InvoiceAdministrationService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        InvoiceEmailDeliveryService.Default,
        InvoiceCancellationService.Default,
        ManualInvoiceCreationRequests.Default,
        Layer.mock(DotyposService, {
          getCustomer: () => Effect.succeedSome(customer),
          updateCustomerDetails: () => Effect.succeed(customer),
        }),
        Layer.mock(ReservationAdministrationService, {})
      ).pipe(
        Layer.provide(notices),
        Layer.provide(mail),
        Layer.provideMerge(repositories)
      )
    ),
    Layer.provideMerge(database.layer)
  );
  /** Runs one administrator change and answers what its record says. */
  const record = async <A, E>(
    operation: AdministrationOperationReference,
    change: (
      service: InvoiceAdministrationService["Service"]
    ) => Effect.Effect<A, E>
  ) =>
    (
      await Effect.runPromise(
        storedActionOf(
          operation,
          actor.administrator,
          Effect.flatMap(InvoiceAdministrationService, change)
        ).pipe(Effect.provide(layer))
      )
    ).record;

  return {
    refuse,
    mailed: () => provider.mailed().length,
    create: () =>
      record("administration.createInvoice", (service) =>
        service.create(input, actor)
      ),
    resend: () =>
      record("administration.resendInvoice", (service) =>
        service.retry(invoiceId)
      ),
    cancel: (confirmedCustomerNotice = true) =>
      record("administration.cancelInvoice", (service) =>
        service.cancel({ invoiceId, actor, confirmedCustomerNotice })
      ),
  };
};

describe.skipIf(!testDatabase)(
  "What the record of an invoice change says, on disposable Postgres",
  () => {
    test("creating an invoice made it, also when its email failed", async () => {
      const invoice = await setUp();
      expect(await invoice.create()).toBe("succeeded");
      expect(invoice.mailed()).toBe(2);
      expect(await invoice.create()).toBe("replayed");
      expect(invoice.mailed()).toBe(2);

      const unsent = await setUp();
      unsent.refuse("customer", "internal");
      expect(await unsent.create()).toBe("succeeded");
      expect(unsent.mailed()).toBe(0);
    });

    test.each(["create", "resend"] as const)(
      "a repeated %s follows the emails the invoice still owes",
      async (repeat) => {
        const invoice = await setUp();
        invoice.refuse("customer", "internal");
        await invoice.create();

        expect(await invoice[repeat]()).toBe(notDelivered);
        invoice.refuse("internal");
        expect(await invoice[repeat]()).toBe("succeeded");
        expect(invoice.mailed()).toBe(1);
        // Only the internal copy is owed now, so it decides.
        expect(await invoice[repeat]()).toBe(notDelivered);
        invoice.refuse();
        expect(await invoice[repeat]()).toBe("succeeded");
        expect(await invoice[repeat]()).toBe("replayed");
        expect(invoice.mailed()).toBe(2);
      }
    );

    test("the customer's email decides when only the internal copy was sent", async () => {
      const invoice = await setUp();
      invoice.refuse("customer", "internal");
      await invoice.create();
      invoice.refuse("customer");

      expect(await invoice.resend()).toBe(notDelivered);
      expect(invoice.mailed()).toBe(1);
    });

    test("cancelling an invoice cancelled it, also when its notices failed", async () => {
      const invoice = await setUp();
      await invoice.create();
      expect(await invoice.cancel(false)).toBe(
        "failed: InvoiceCancellationError"
      );
      invoice.refuse("customer", "internal");
      expect(await invoice.cancel()).toBe("succeeded");
      // A repeated cancellation doesn't send the owed notices.
      invoice.refuse();
      expect(await invoice.cancel()).toBe("replayed");
      expect(invoice.mailed()).toBe(2);

      const notified = await setUp();
      await notified.create();
      expect(await notified.cancel()).toBe("succeeded");
      expect(notified.mailed()).toBe(4);
    });

    test("resending a cancelled invoice's notices follows the notices delivered", async () => {
      const invoice = await setUp();
      await invoice.create();
      invoice.refuse("customer", "internal");
      await invoice.cancel();

      expect(await invoice.resend()).toBe(notDelivered);
      invoice.refuse("internal");
      expect(await invoice.resend()).toBe("succeeded");
      expect(invoice.mailed()).toBe(3);
      expect(await invoice.resend()).toBe(notDelivered);
      invoice.refuse();
      expect(await invoice.resend()).toBe("succeeded");
      expect(await invoice.resend()).toBe("replayed");
      expect(invoice.mailed()).toBe(4);
    });
  }
);
