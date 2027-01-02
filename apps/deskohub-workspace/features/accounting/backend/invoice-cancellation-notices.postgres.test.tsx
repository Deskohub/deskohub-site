import { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  EmailDeliveryIdSchema,
  type EmailMessage,
  type EmailProviderConfig,
} from "@deskohub/email";
import {
  EmailConfigTag,
  EmailServiceError,
  EmailServiceTag,
} from "@deskohub/email/backend/service";
import { dispatchDeliveryReport } from "@deskohub/workspace-backend/shared/backend/email/delivery-reports";
import { postHogDeliveryReport } from "@deskohub/workspace-backend/shared/backend/email/posthog-delivery-report";
import { standaloneDeliveryReportHandlers } from "@deskohub/workspace-backend/workers/email-delivery-report-handlers";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Effect, Exit, Layer, Schema } from "effect";
import type { InvoiceEmailDeliveryAudience } from "@/features/accounting/invoice-email-delivery";
import { workspaceDefaultFromAddress } from "@/shared/backend/config/email.config";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { AccountingDocumentSnapshots } from "./accounting-document-snapshots";
import { InvoiceCancellationRepository } from "./invoice-cancellation.repository";
import { makeInvoiceCancellationTestKit } from "./invoice-cancellation.test-utils";
import {
  type IInvoiceCancellationNotices,
  InvoiceCancellationNotices,
} from "./invoice-cancellation-notices";
import { InvoiceEmailDeliveryService } from "./invoice-email-delivery.service";

mock.module("server-only", () => ({}));

// Cancellations pin their invoices, which suites sharing the configured
// database delete, so the suite owns its database.
const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "invoice_cancellation_notices"
);
afterAll(() => testDatabase?.close());
// The kit only touches the database when a test calls it.
const kit = testDatabase ? makeInvoiceCancellationTestKit(testDatabase) : null;
const requireKit = () => requireTestDatabase(kit);
const cancel: ReturnType<typeof makeInvoiceCancellationTestKit>["cancel"] = (
  input
) => requireKit().cancel(input);
const issueManualInvoice: ReturnType<
  typeof makeInvoiceCancellationTestKit
>["issueManualInvoice"] = (...args) => requireKit().issueManualInvoice(...args);
const makeActor: ReturnType<
  typeof makeInvoiceCancellationTestKit
>["makeActor"] = (label) => requireKit().makeActor(label);
const query: ReturnType<typeof makeInvoiceCancellationTestKit>["query"] = (
  text,
  values
) => requireKit().query(text, values);
const run: ReturnType<typeof makeInvoiceCancellationTestKit>["run"] = (
  effect,
  keys
) => requireKit().run(effect, keys);

const emailConfig: EmailProviderConfig = {
  provider: "console",
  defaultFrom: {
    email: workspaceDefaultFromAddress,
    name: "Deskohub Workspace",
  },
};

const noticeCategory = "workspace-invoice-cancellation-notice";

/**
 * A fake email service that records each message and can refuse some. As the
 * provider does, it delivers one message per idempotency key and answers a
 * repeated key with the first message's ID.
 */
const makeMailbox = () => {
  const sent: EmailMessage[] = [];
  let onAccepted = (_message: EmailMessage): Effect.Effect<void> => Effect.void;
  let failing = (_message: EmailMessage) => false;
  let onSend = (_message: EmailMessage): Effect.Effect<void> => Effect.void;
  const service = {
    send: (message: EmailMessage) =>
      Effect.gen(function* () {
        yield* onSend(message);
        if (failing(message)) {
          return yield* new EmailServiceError("synthetic provider failure");
        }
        assert(message.idempotencyKey !== undefined);
        const earlier = sent.findIndex(
          ({ idempotencyKey }) => idempotencyKey === message.idempotencyKey
        );
        const position = earlier === -1 ? sent.push(message) : earlier + 1;
        yield* onAccepted(message);
        return {
          id: EmailDeliveryIdSchema.make(`email-${position}`),
          status: "sent" as const,
          provider: "test",
          timestamp: new Date(),
        };
      }),
    sendBatch: () => Effect.die("Notice tests do not send batches."),
  };
  return {
    sent,
    notices: () =>
      sent.filter((message) => message.tags?.[0] === noticeCategory),
    failWhen: (predicate: (message: EmailMessage) => boolean) => {
      failing = predicate;
    },
    beforeSend: (effect: (message: EmailMessage) => Effect.Effect<void>) => {
      onSend = effect;
    },
    /** Runs once the provider has the message, before the sender knows. */
    afterAcceptance: (
      effect: (message: EmailMessage) => Effect.Effect<void>
    ) => {
      onAccepted = effect;
    },
    layer: Layer.mergeAll(
      Layer.succeed(EmailServiceTag, service),
      Layer.succeed(EmailConfigTag, emailConfig)
    ),
  };
};

// Manual invoices carry their recipient, so the snapshot reader stays unused.
const unusedSnapshots = Layer.mock(AccountingDocumentSnapshots, {
  find: () => Effect.die("manual invoices have no source snapshot"),
});

const noticesLayer = (mailbox: ReturnType<typeof makeMailbox>) =>
  InvoiceCancellationNotices.Default.pipe(
    Layer.provide(Layer.mergeAll(mailbox.layer, unusedSnapshots))
  );

const withNotices = <A, E>(
  mailbox: ReturnType<typeof makeMailbox>,
  effect: Effect.Effect<A, E, InvoiceCancellationNotices>
) => run(effect.pipe(Effect.provide(noticesLayer(mailbox))));

const deliverOriginal = (
  mailbox: ReturnType<typeof makeMailbox>,
  invoiceId: InvoiceId
) =>
  run(
    Effect.flatMap(InvoiceEmailDeliveryService, (service) =>
      service.deliverByInvoiceId({ invoiceId })
    ).pipe(
      Effect.provide(
        InvoiceEmailDeliveryService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              mailbox.layer,
              unusedSnapshots,
              noticesLayer(mailbox)
            )
          )
        )
      )
    )
  );

const deliverNotices = (
  mailbox: ReturnType<typeof makeMailbox>,
  input: Parameters<IInvoiceCancellationNotices["deliver"]>[0]
) =>
  withNotices(
    mailbox,
    Effect.flatMap(InvoiceCancellationNotices, (notices) =>
      notices.deliver(input)
    )
  );

const ensureOwed = (
  mailbox: ReturnType<typeof makeMailbox>,
  invoiceId: InvoiceId
) =>
  withNotices(
    mailbox,
    Effect.flatMap(InvoiceCancellationNotices, (notices) =>
      notices.ensureOwed(invoiceId)
    )
  );

const claimNotice = (
  invoiceId: InvoiceId,
  audience: InvoiceEmailDeliveryAudience
) =>
  run(
    Effect.flatMap(InvoiceCancellationRepository, (cancellations) =>
      cancellations.claimNotice({ invoiceId, audience })
    )
  );

const readNotices = (invoiceId: InvoiceId) =>
  query<{
    audience: string;
    state: string;
    attempt_count: number;
    accepted_at: Date | null;
  }>(
    `select audience, state, attempt_count, accepted_at
     from invoice_cancellation_notice_deliveries
     where invoice_id = $1 order by audience`,
    [invoiceId]
  );

const noticeMetadataSchema = Schema.Struct({
  audience: Schema.Literals(["customer", "internal"]),
});

const audienceOf = (message: EmailMessage): InvoiceEmailDeliveryAudience =>
  Schema.decodeUnknownSync(noticeMetadataSchema)(message.metadata).audience;

describe.skipIf(!testDatabase)(
  "InvoiceCancellationNotices on disposable Postgres",
  () => {
    test("a never-sent invoice notifies only internal accounting, with the corrective PDF", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-never-sent");
      const invoice = await issueManualInvoice(actor);
      const recording = await run(cancel({ invoiceId: invoice.id, actor }));

      const result = await deliverNotices(mailbox, {
        invoiceId: invoice.id,
        claims: recording.claims,
      });

      expect(recording.claims.map((claim) => claim.audience)).toEqual([
        "internal",
      ]);
      expect(result).toEqual({
        changed: true,
        notices: {
          customer: "not_owed",
          internal: "accepted",
          needsAttention: false,
        },
      });
      expect(mailbox.notices().map(audienceOf)).toEqual(["internal"]);
      const [notice] = mailbox.notices();
      assert(notice !== undefined);
      const [attachment] = notice.attachments ?? [];
      assert(attachment !== undefined);
      expect(attachment.filename).toBe(
        `${recording.record.correctiveDocumentNumber}.pdf`
      );
      assert(Buffer.isBuffer(attachment.content));
      expect(attachment.content.subarray(0, 5).toString()).toBe("%PDF-");
      expect(notice.idempotencyKey).toBe(
        `workspace-invoice-cancellation-internal-${invoice.id}`
      );
      expect(await readNotices(invoice.id)).toMatchObject([
        { audience: "internal", state: "accepted", attempt_count: 1 },
      ]);
    });

    test("a sent invoice notifies the customer and internal accounting at the original recipients", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-sent");
      const invoice = await issueManualInvoice(actor);
      await deliverOriginal(mailbox, invoice.id);
      const original = new Map(
        mailbox.sent.map((message) => [audienceOf(message), message.to])
      );
      const recording = await run(
        cancel({ invoiceId: invoice.id, actor, confirmedCustomerNotice: true })
      );

      const result = await deliverNotices(mailbox, {
        invoiceId: invoice.id,
        claims: recording.claims,
      });

      expect(result.notices).toMatchObject({
        customer: "accepted",
        internal: "accepted",
      });
      expect(
        mailbox.notices().map((message) => [audienceOf(message), message.to])
      ).toEqual([
        ["customer", original.get("customer")],
        ["internal", original.get("internal")],
      ]);
      expect(
        mailbox.notices().map((message) => message.attachments?.[0]?.filename)
      ).toEqual([
        `${recording.record.correctiveDocumentNumber}.pdf`,
        `${recording.record.correctiveDocumentNumber}.pdf`,
      ]);
    });

    test("a failed notice stays retryable and is accepted once", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-retry");
      const invoice = await issueManualInvoice(actor);
      const recording = await run(cancel({ invoiceId: invoice.id, actor }));
      mailbox.failWhen(() => true);

      await expect(
        deliverNotices(mailbox, {
          invoiceId: invoice.id,
          claims: recording.claims,
        })
      ).rejects.toMatchObject({
        _tag: "InvoiceEmailDeliveryError",
        code: "email_delivery_failed",
      });
      expect(await readNotices(invoice.id)).toMatchObject([
        { audience: "internal", state: "failed", attempt_count: 1 },
      ]);

      mailbox.failWhen(() => false);
      const retry = await claimNotice(invoice.id, "internal");
      assert(retry !== null);
      const retried = await deliverNotices(mailbox, {
        invoiceId: invoice.id,
        claims: [retry],
      });
      const replay = await run(cancel({ invoiceId: invoice.id, actor }));
      const replayed = await deliverNotices(mailbox, {
        invoiceId: invoice.id,
        claims: replay.claims,
      });

      expect(retry).toEqual({ audience: "internal", attemptNumber: 2 });
      expect(retried.notices.internal).toBe("accepted");
      expect(await claimNotice(invoice.id, "internal")).toBeNull();
      expect(replay).toMatchObject({ changed: false, claims: [] });
      expect(replayed.changed).toBe(false);
      expect(mailbox.notices()).toHaveLength(1);
      expect(await readNotices(invoice.id)).toMatchObject([
        { audience: "internal", state: "accepted", attempt_count: 2 },
      ]);
    });

    test("an internal failure keeps the customer's accepted notice and reports it", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-internal-failure");
      const invoice = await issueManualInvoice(actor);
      await deliverOriginal(mailbox, invoice.id);
      const recording = await run(
        cancel({ invoiceId: invoice.id, actor, confirmedCustomerNotice: true })
      );
      mailbox.failWhen((message) => audienceOf(message) === "internal");

      await expect(
        deliverNotices(mailbox, {
          invoiceId: invoice.id,
          claims: recording.claims,
        })
      ).rejects.toMatchObject({
        code: "email_delivery_failed",
        customerDelivered: true,
      });
      expect(await readNotices(invoice.id)).toMatchObject([
        { audience: "customer", state: "accepted" },
        { audience: "internal", state: "failed" },
      ]);
      expect(await claimNotice(invoice.id, "customer")).toBeNull();
    });

    test("owes the customer nothing for a live or never-sent invoice", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-not-owed");
      const live = await issueManualInvoice(actor);
      const neverSent = await issueManualInvoice(actor);
      await run(cancel({ invoiceId: neverSent.id, actor }));

      await ensureOwed(mailbox, live.id);
      await ensureOwed(mailbox, neverSent.id);

      expect(mailbox.notices()).toEqual([]);
      expect(await readNotices(live.id)).toEqual([]);
      expect(
        (await readNotices(neverSent.id)).map((row) => row.audience)
      ).toEqual(["internal"]);
    });

    test("an original email accepted after the cancellation sends the customer notice exactly once", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-late-acceptance");
      const invoice = await issueManualInvoice(actor);
      const cancellations: { claims: readonly { audience: string }[] }[] = [];
      // The administrator cancels while the customer's original email is
      // with the provider: the claim was taken, acceptance not yet recorded.
      mailbox.beforeSend((message) =>
        message.tags?.[0] === "workspace-invoice-customer"
          ? Effect.promise(() =>
              run(
                cancel({
                  invoiceId: invoice.id,
                  actor,
                  confirmedCustomerNotice: true,
                })
              ).then((result) => {
                cancellations.push(result);
              })
            )
          : Effect.void
      );

      await expect(deliverOriginal(mailbox, invoice.id)).rejects.toMatchObject({
        code: "invoice_cancelled",
        customerDelivered: true,
      });
      mailbox.beforeSend(() => Effect.void);
      // A later pass of the original sender finds the notice already sent.
      await ensureOwed(mailbox, invoice.id);

      expect(cancellations).toHaveLength(1);
      expect(cancellations[0]?.claims.map((claim) => claim.audience)).toEqual([
        "internal",
      ]);
      expect(mailbox.notices().map(audienceOf)).toEqual(["customer"]);
      expect(await readNotices(invoice.id)).toMatchObject([
        { audience: "customer", state: "accepted", attempt_count: 1 },
        { audience: "internal", state: "processing" },
      ]);
    });

    const expireClaims = (table: string, invoiceId: InvoiceId) =>
      query(
        `update ${table} set updated_at = updated_at - interval '90 seconds'
         where invoice_id = $1`,
        [invoiceId]
      );
    const retryNotices = async (
      mailbox: ReturnType<typeof makeMailbox>,
      invoiceId: InvoiceId
    ) => {
      for (const audience of ["customer", "internal"] as const) {
        const claim = await claimNotice(invoiceId, audience);
        if (claim)
          await deliverNotices(mailbox, { invoiceId, claims: [claim] });
      }
    };
    const audiencesPerEmail = (messages: readonly EmailMessage[]) =>
      messages.map(audienceOf).sort();

    test("a sender that dies before or after the provider accepts leaves each email sent exactly once", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-sender-dies");
      const invoice = await issueManualInvoice(actor);
      const originals = () =>
        mailbox.sent.filter((message) => message.tags?.[0] !== noticeCategory);
      const dies = () => Effect.die(new Error("synthetic worker death"));
      const deliverOriginalSafely = () =>
        deliverOriginal(mailbox, invoice.id).then(Exit.succeed, Exit.fail);

      // Nothing reached the provider.
      mailbox.beforeSend(dies);
      expect(Exit.isFailure(await deliverOriginalSafely())).toBe(true);
      expect(originals()).toEqual([]);
      mailbox.beforeSend(() => Effect.void);
      // Within the lease the lost claim still holds the customer's email back.
      await deliverOriginal(mailbox, invoice.id);
      expect(audiencesPerEmail(originals())).toEqual(["internal"]);
      await expireClaims("invoice_email_deliveries", invoice.id);
      // The provider took the customer's email and the sender died.
      mailbox.afterAcceptance(dies);
      expect(Exit.isFailure(await deliverOriginalSafely())).toBe(true);
      mailbox.afterAcceptance(() => Effect.void);
      await expireClaims("invoice_email_deliveries", invoice.id);
      await deliverOriginal(mailbox, invoice.id);
      await deliverOriginal(mailbox, invoice.id);

      expect(audiencesPerEmail(originals())).toEqual(["customer", "internal"]);
      expect(
        await query(
          `select audience, state from invoice_email_deliveries
           where invoice_id = $1 order by audience`,
          [invoice.id]
        )
      ).toEqual([
        { audience: "customer", state: "accepted" },
        { audience: "internal", state: "accepted" },
      ]);

      const { claims } = await run(
        cancel({ invoiceId: invoice.id, actor, confirmedCustomerNotice: true })
      );
      // The recording's claims are lost, then a retry dies after acceptance.
      expect(claims).toHaveLength(2);
      await retryNotices(mailbox, invoice.id);
      expect(mailbox.notices()).toEqual([]);
      await expireClaims("invoice_cancellation_notice_deliveries", invoice.id);
      mailbox.afterAcceptance(dies);
      const died = await retryNotices(mailbox, invoice.id).then(
        Exit.succeed,
        Exit.fail
      );
      expect(Exit.isFailure(died)).toBe(true);
      mailbox.afterAcceptance(() => Effect.void);
      await expireClaims("invoice_cancellation_notice_deliveries", invoice.id);
      await retryNotices(mailbox, invoice.id);
      await retryNotices(mailbox, invoice.id);

      expect(audiencesPerEmail(mailbox.notices())).toEqual([
        "customer",
        "internal",
      ]);
      expect(await readNotices(invoice.id)).toMatchObject([
        { audience: "customer", state: "accepted" },
        { audience: "internal", state: "accepted" },
      ]);
    });

    test("a slow sender and the worker that took over its expired claim send one notice", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-slow-sender");
      const invoice = await issueManualInvoice(actor);
      const { claims } = await run(cancel({ invoiceId: invoice.id, actor }));
      // The takeover runs while the first sender waits for the provider.
      mailbox.beforeSend(() =>
        Effect.promise(async () => {
          mailbox.beforeSend(() => Effect.void);
          await expireClaims(
            "invoice_cancellation_notice_deliveries",
            invoice.id
          );
          await retryNotices(mailbox, invoice.id);
        })
      );

      await deliverNotices(mailbox, { invoiceId: invoice.id, claims });
      await retryNotices(mailbox, invoice.id);

      expect(audiencesPerEmail(mailbox.notices())).toEqual(["internal"]);
      expect(await readNotices(invoice.id)).toMatchObject([
        { audience: "internal", state: "accepted", attempt_count: 2 },
      ]);
    });

    test("a delivery report about either email changes no ledger and allows no second send", async () => {
      const mailbox = makeMailbox();
      const actor = await makeActor("notice-late-report");
      const invoice = await issueManualInvoice(actor);
      await deliverOriginal(mailbox, invoice.id);
      const { claims } = await run(
        cancel({ invoiceId: invoice.id, actor, confirmedCustomerNotice: true })
      );
      await deliverNotices(mailbox, { invoiceId: invoice.id, claims });
      const readLedgers = () =>
        query(
          `select 'email' as ledger, d.* from invoice_email_deliveries d
             where invoice_id = $1
           union all
           select 'notice', d.* from invoice_cancellation_notice_deliveries d
             where invoice_id = $1
           order by ledger, audience`,
          [invoice.id]
        );
      const before = await readLedgers();

      for (const message of mailbox.sent) {
        for (const status of ["bounced", "failed", "delivered"] as const) {
          const outcome = await run(
            dispatchDeliveryReport(
              postHogDeliveryReport({
                messageId: EmailDeliveryIdSchema.make("email-1"),
                status,
                statusAt: null,
                polledAt: Temporal.Now.instant().add({ hours: 48 }),
                tags: {
                  category: message.tags?.[0] ?? "",
                  deploymentEnvironment: "development",
                },
                deploymentEnvironment: "development",
              }),
              standaloneDeliveryReportHandlers
            ).pipe(Effect.provide(StandaloneHostFeatureFlagSources))
          );
          expect(outcome).toEqual({
            status: "ignored",
            reason: "unhandled_email_kind",
          });
        }
      }
      await retryNotices(mailbox, invoice.id);

      expect(before).toHaveLength(4);
      expect(await readLedgers()).toEqual(before);
      expect(mailbox.sent).toHaveLength(4);
    });
  }
);
