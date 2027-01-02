import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  EmailDeliveryIdSchema,
  type EmailMessage,
  type EmailProvider,
  EmailProviders,
  EmailServiceTag,
} from "@deskohub/email";
import { EmailDeliveryObserver } from "@deskohub/email/backend/email-delivery-observer";
import { resendSimulatorAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { moneyCodec } from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import type { passPurchases } from "../../../db/schema";
import { renderMagicLinkEmail } from "../../../features/account/auth/magic-link-email";
import { makeMagicLinkEmailDelivery } from "../../../features/account/auth/send-magic-link-email";
import { sendEntryPackPurchaseEmail } from "../../../features/passes/backend/entry-pack-purchase-email";
import { sendUnlimitedAutoRenewalCancellationEmail } from "../../../features/passes/backend/unlimited-auto-renewal-cancellation-email";
import { sendUnlimitedAutoRenewalReminderEmail } from "../../../features/passes/backend/unlimited-auto-renewal-reminder-email";
import { sendUnlimitedRenewalFailureEmail } from "../../../features/passes/backend/unlimited-renewal-failure-email";
import { workspaceEmailRecipient } from "../email/workspace-email-recipients";
import {
  WorkspaceEmailConfigLayer,
  workspaceDefaultFromAddress,
} from "./email.config";

const testConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    VERCEL_ENV: "development",
    WORKSPACE_DEPLOYMENT_STAGE: "production",
    WORKSPACE_PUBLIC_ORIGIN: "https://workspace.deskohub.cz",
    RESERVATION_ACCESS_TOKEN_SECRET: "synthetic-reservation-access-secret",
  })
);

const makeRecordingWorkspaceEmailLayer = () => {
  const sent: EmailMessage[] = [];
  const provider: EmailProvider = {
    name: "recording",
    send: (message) =>
      Effect.sync(() => {
        sent.push(message);
        return {
          id: EmailDeliveryIdSchema.make(`recorded-${sent.length}`),
          status: "sent" as const,
          provider: "recording",
          timestamp: new Date("2027-01-02T10:00:00Z"),
        };
      }),
    sendBatch: (messages) =>
      Effect.sync(() =>
        messages.map((message, index) => {
          sent.push(message);
          return {
            id: EmailDeliveryIdSchema.make(`recorded-batch-${index}`),
            status: "sent" as const,
            provider: "recording",
            timestamp: new Date("2027-01-02T10:00:00Z"),
          };
        })
      ),
  };

  const layer = EmailServiceTag.RecipientRouted.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(EmailProviders, {
          transactional: [provider],
          marketing: [provider],
          marketingCategories: new Set<string>(),
        }),
        Layer.succeed(EmailDeliveryObserver, EmailDeliveryObserver.none)
      )
    ),
    Layer.provideMerge(WorkspaceEmailConfigLayer),
    Layer.provide(testConfig)
  );

  return { sent, layer };
};

const ignoredDirs = new Set([
  ".next",
  ".turbo",
  "dist",
  "generated",
  "node_modules",
]);

const walkTsFiles = (dir: string): string[] => {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) {
        files.push(...walkTsFiles(full));
      }
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.includes(".test.")
    ) {
      files.push(full);
    }
  }
  return files;
};

describe("Workspace default replyTo rule", () => {
  const realCustomer = {
    email: resendSimulatorAddress("delivered", "customer"),
    name: "Ada Lovelace",
  };

  test("applies workspaceEmailRecipient to every pass sender, sign-in sender, and any new sender omitting replyTo", async () => {
    const { sent, layer } = makeRecordingWorkspaceEmailLayer();
    const orderId = orderIdSchema.make("01900000-0000-7000-8000-000000000014");
    const paymentAttemptId = paymentAttemptIdSchema.make(
      "01900000-0000-7000-8000-000000000015"
    );
    const buyerAccountId = customerAccountIdSchema.make("synthetic-buyer");
    const paidAt = Temporal.Instant.from("2027-01-02T09:30:00Z");
    const validFrom = plainDateStringSchema.make("2027-01-02");
    const validUntil = plainDateStringSchema.make("2027-03-02");
    const subtotal = Schema.decodeUnknownSync(moneyCodec)({
      value: 150000,
      exponent: 2,
      currency: "CZK",
    });
    const quote = {
      product: { kind: "entry-pack", tier: "open-space", size: 5 },
      discountableSubtotal: subtotal,
      discounts: [],
      totalDiscount: { ...subtotal, value: 0 },
      discountedSubtotal: subtotal,
    } as const;
    const purchase: typeof passPurchases.$inferSelect = {
      id: orderId,
      product: "entry-pack",
      tier: "open-space",
      buyerAccountId,
      holderAccountId: buyerAccountId,
      entryCount: 5,
      unlimitedCoffee: false,
      unlimitedMonitorOption: null,
      holdsExpireAt: null,
      status: "active",
      validFrom,
      validUntil,
      accessEndsOn: null,
      buyerConfirmationDeliveredAt: null,
      quote,
      locale: "en-US",
      createdAt: paidAt,
      giftIssuedAt: null,
      giftClaimedAt: null,
      holderVersion: 0,
      renewsPassId: null,
      autoRenew: false,
      renewalAgreementId: null,
      renewedDeskName: null,
    };

    const magicLink = makeMagicLinkEmailDelivery(
      renderMagicLinkEmail,
      { isVercelPreview: false, isLocalDevelopment: false },
      layer,
      () => undefined
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* sendEntryPackPurchaseEmail({
          purchase,
          price: { quote },
          paidAt,
          paymentAttemptId,
          buyer: realCustomer,
          holderEmail: null,
          invoiceRequested: false,
          earlyStartRequested: false,
        });
        yield* sendUnlimitedAutoRenewalReminderEmail({
          orderId,
          paymentAttemptId,
          renewalOn: validUntil,
          amount: subtotal,
          recipient: realCustomer,
          locale: "en-US",
          managementUrl: "https://workspace.deskohub.cz/en-US/account/passes",
        });
        yield* sendUnlimitedAutoRenewalCancellationEmail({
          orderId,
          paymentAttemptId,
          recipient: realCustomer,
          locale: "en-US",
          cancelledAt: paidAt,
          lastPaidDay: validUntil,
          chargeUnderWay: false,
        });
        yield* sendUnlimitedRenewalFailureEmail({
          orderId,
          agreementId: "agreement-1",
          outcome: "payment-failed",
          renewalOn: validUntil,
          amount: subtotal,
          recipient: realCustomer,
          locale: "en-US",
          checkoutUrl: "https://workspace.deskohub.cz/en-US/passes/unlimited",
        });
        yield* magicLink.deliver({
          email: realCustomer.email,
          url: "https://workspace.deskohub.cz/api/auth/magic-link/verify?token=synthetic",
          locale: "en-US",
        });
        // A hypothetical new sender that omits replyTo still inherits workspaceEmailRecipient.
        const mailer = yield* EmailServiceTag;
        yield* mailer.send({
          from: { email: workspaceDefaultFromAddress, name: "Deskohub" },
          to: realCustomer,
          subject: "Future sender",
          text: "Hello",
        });
      }).pipe(Effect.provide(Layer.mergeAll(layer, testConfig)))
    );

    expect(sent).toHaveLength(6);
    for (const message of sent) {
      expect(message.replyTo).toEqual(workspaceEmailRecipient);
      expect(message.replyTo?.email).not.toBe(workspaceDefaultFromAddress);
    }
  });

  test("every Workspace email config shares WorkspaceEmailConfigLayer and no sender replies to the unroutable sender address", () => {
    const repoRoot = resolve(import.meta.dir, "../../../../../..");
    const files = [
      ...walkTsFiles(join(repoRoot, "packages/workspace-backend/src")),
      ...walkTsFiles(join(repoRoot, "apps/deskohub-workspace")),
    ];
    const makeConfigCallers: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (content.includes("makeEmailConfigLayer(")) {
        makeConfigCallers.push(file);
      }
      expect(content).not.toContain(
        `replyTo: { email: "${workspaceDefaultFromAddress}"`
      );
      expect(content).not.toContain(
        "replyTo: { email: workspaceDefaultFromAddress"
      );
    }

    expect(makeConfigCallers).toEqual([
      resolve(import.meta.dir, "email.config.ts"),
    ]);
  });
});
