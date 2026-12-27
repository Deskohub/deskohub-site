import { describe, expect, test } from "bun:test";
import {
  type EmailDocument,
  EmailDocumentForPublication,
} from "@deskohub/workspace-admin-api";
import {
  isPublishedEmailCompatibleWithDelivery,
  validatePublishedEmailForAutomationTrigger,
  validatePublishedEmailForDelivery,
} from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-published-email";
import { Effect, Exit, Schema } from "effect";
import { discountEmailDocumentFixture } from "./email-campaigns.test-utils";

const discountId = "01900000-0000-7000-8000-000000000001";
const publish = Schema.decodeUnknownSync(EmailDocumentForPublication);

const withBody = (
  encoded: ReturnType<typeof discountEmailDocumentFixture>,
  values: readonly unknown[],
  body: readonly unknown[]
) => ({
  ...encoded,
  values: [...encoded.values, ...values],
  translations: {
    "cs-CZ": {
      ...encoded.translations["cs-CZ"],
      texts: {
        body: [...(encoded.translations["cs-CZ"]?.texts.body ?? []), ...body],
      },
    },
  },
});

const discountDocument = publish(discountEmailDocumentFixture(discountId));
const triggerDiscountDocument = publish(
  withBody(
    discountEmailDocumentFixture(discountId),
    [
      {
        name: "pass",
        source: { kind: "trigger", trigger: "entry-pack-expiring" },
      },
    ],
    [{ _tag: "Value", name: "pass", field: ["firstName"] }]
  )
);
const customerDiscountDocument = publish(
  withBody(
    discountEmailDocumentFixture(discountId),
    [
      {
        name: "first_name",
        source: {
          kind: "customer",
          path: ["profile", "customer", "displayName"],
        },
      },
    ],
    [{ _tag: "Value", name: "first_name" }]
  )
);

const linkFailure = (document: EmailDocument) => {
  const exit = Effect.runSyncExit(
    Effect.flip(validatePublishedEmailForDelivery(document, "automated"))
  );
  return Exit.isSuccess(exit) ? exit.value : undefined;
};

describe("published emails on automated campaigns", () => {
  test("accepts discount values on automated and one-off delivery", () => {
    expect(
      isPublishedEmailCompatibleWithDelivery(discountDocument, "automated")
    ).toBe(true);
    expect(
      isPublishedEmailCompatibleWithDelivery(discountDocument, "once")
    ).toBe(true);
    expect(linkFailure(discountDocument)).toBeUndefined();
    expect(
      Exit.isSuccess(
        Effect.runSyncExit(
          validatePublishedEmailForAutomationTrigger(discountDocument, {
            _tag: "ReservationBooked",
          })
        )
      )
    ).toBe(true);
  });

  test("accepts an operational email on both deliveries", () => {
    const document: EmailDocument = {
      ...discountDocument,
      purpose: "operational",
    };
    for (const delivery of ["once", "automated"] as const)
      expect(isPublishedEmailCompatibleWithDelivery(document, delivery)).toBe(
        true
      );
  });

  test("refuses customer values and trigger values combined with discounts", () => {
    for (const [document, reason] of [
      [customerDiscountDocument, "automated-customer-values"],
      [triggerDiscountDocument, "automated-trigger-with-discounts"],
    ] as const) {
      expect(
        isPublishedEmailCompatibleWithDelivery(document, "automated")
      ).toBe(false);
      expect(linkFailure(document)).toMatchObject({
        _tag: "CampaignPublishedEmailInvalid",
        reason,
      });
      const refusal = Effect.runSyncExit(
        Effect.flip(
          validatePublishedEmailForAutomationTrigger(document, {
            _tag: "EntryPackExpiring",
          })
        )
      );
      expect(Exit.isSuccess(refusal) && refusal.value).toMatchObject({
        _tag: "AutomationFlowInvalid",
      });
    }
  });

  test("refuses discount values on pass reminder automations", () => {
    for (const _tag of ["EntryPackExpiring", "UnlimitedEnding"] as const) {
      const refusal = Effect.runSyncExit(
        Effect.flip(
          validatePublishedEmailForAutomationTrigger(discountDocument, { _tag })
        )
      );
      expect(Exit.isSuccess(refusal) && refusal.value).toMatchObject({
        _tag: "AutomationFlowInvalid",
      });
    }
  });
});
