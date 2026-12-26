import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { EmailId, EmailVersionId } from "@deskohub/workspace-admin-api";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "@deskohub/workspace-backend/db/database.service";
import {
  emailCampaignRecipients,
  promotionCodes,
} from "@deskohub/workspace-backend/db/schema";
import {
  type EmailDeliveryOutcome,
  emailDiscountIssuances,
  emailPreparations,
} from "@deskohub/workspace-backend/db/schema/emails";
import { EmailPersistence } from "@deskohub/workspace-backend/features/emails/backend/email-persistence.service";
import { EmailRecipientPersistence } from "@deskohub/workspace-backend/features/emails/backend/email-recipient-persistence.service";
import { renderEmailContent } from "@deskohub/workspace-backend/features/emails/body/email-content";
import { onceEmailContentLocale } from "@deskohub/workspace-backend/features/emails/email-content-locale";
import type { CustomerValues } from "@deskohub/workspace-backend/features/emails/values/customer/customer-values.service";
import { EmailDiscountValues } from "@deskohub/workspace-backend/features/emails/values/discount/email-discount-values.service";
import { EmailRecipientPreparation } from "@deskohub/workspace-backend/features/emails/values/preparation/email-recipient-preparation.service";
import type { CampaignSendId } from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import type {
  CampaignPurpose,
  CampaignTemplateKey,
} from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import { and, eq, exists, inArray, notExists, sql } from "drizzle-orm";
import { Effect, Layer, Result } from "effect";
import { sendConsentActive } from "./campaign-send-consent";

export type FrozenCampaignEmail = {
  readonly emailId: EmailId;
  readonly versionId: EmailVersionId;
};

type PersonalizationRecipient = FrozenCampaignEmail & {
  readonly sendId: CampaignSendId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly locale: Locale;
};

const recipientPreparation = (input: PersonalizationRecipient) =>
  and(
    eq(emailPreparations.sendId, input.sendId),
    eq(emailPreparations.dotyposCustomerId, input.dotyposCustomerId),
    eq(emailPreparations.emailVersionId, input.versionId),
    eq(emailPreparations.locale, input.locale)
  );

/** A ready snapshot may outlive a code an operator disabled. */
const activeRecipientOffer = (db: WorkspaceDatabaseClient) =>
  notExists(
    db
      .select({ name: emailDiscountIssuances.valueName })
      .from(emailDiscountIssuances)
      .where(
        and(
          eq(emailDiscountIssuances.preparationId, emailPreparations.id),
          notExists(
            db
              .select({ id: promotionCodes.id })
              .from(promotionCodes)
              .where(
                and(
                  eq(promotionCodes.code, emailDiscountIssuances.code),
                  eq(promotionCodes.kind, "discount"),
                  eq(emailDiscountIssuances.state, "issued"),
                  eq(promotionCodes.enabled, true)
                )
              )
          )
        )
      )
  );

const requestableOffer = (db: WorkspaceDatabaseClient) =>
  and(
    eq(emailPreparations.state, "ready"),
    inArray(emailPreparations.deliveryOutcome, ["delivering", "uncertain"]),
    activeRecipientOffer(db)
  );

/**
 * Reads current consent and code availability in the same database snapshot.
 * An operational email needs no consent.
 */
export const readCampaignOfferEligibility = (
  db: WorkspaceDatabaseClient,
  input: {
    readonly sendId: CampaignSendId;
    readonly purpose: CampaignPurpose;
    readonly versionId: EmailVersionId;
    readonly customerIds: readonly DotyposCustomerId[];
  }
) =>
  db
    .select({
      customerId: emailPreparations.dotyposCustomerId,
      consenting:
        input.purpose === "marketing"
          ? sql<boolean>`${sendConsentActive(db, {
              sendId: input.sendId,
              recipient: emailPreparations.dotyposCustomerId,
            })}`
          : sql<boolean>`true`,
      requestable: sql<boolean>`${requestableOffer(db)}`,
      deliveryOutcome: emailPreparations.deliveryOutcome,
    })
    .from(emailPreparations)
    .where(
      and(
        eq(emailPreparations.sendId, input.sendId),
        eq(emailPreparations.emailVersionId, input.versionId),
        inArray(emailPreparations.dotyposCustomerId, [...input.customerIds])
      )
    );

/** A replay reads saved values. It never prepares or generates them again. */
export const readCampaignRecipientContent = Effect.fn(
  "readCampaignRecipientContent"
)(function* (
  db: WorkspaceDatabaseClient,
  input: PersonalizationRecipient & {
    readonly purpose: CampaignPurpose;
    readonly templateKey: CampaignTemplateKey;
  }
) {
  const [preparation] = yield* db
    .select({ id: emailPreparations.id })
    .from(emailPreparations)
    .where(and(recipientPreparation(input), requestableOffer(db)));
  if (!preparation) return undefined;
  const emails = yield* EmailPersistence;
  const preparations = yield* EmailRecipientPersistence;
  const version = yield* emails.getVersion(input.versionId);
  if (
    !version ||
    version.emailId !== input.emailId ||
    version.document.purpose !== input.purpose ||
    version.document.templateKey !== input.templateKey
  )
    return undefined;
  const snapshots = yield* preparations.readSnapshots(preparation.id);
  const locale = onceEmailContentLocale(version.document, input.locale);
  const content = renderEmailContent({
    document: version.document,
    locale,
    values: Object.fromEntries(
      snapshots.map(({ valueName, value }) => [valueName, value])
    ),
  });
  return Result.isSuccess(content)
    ? { locale, content: content.success }
    : undefined;
});

/**
 * Records only monotonic delivery evidence. A previous uncertain request
 * permanently rules out definitive no-send for this preparation.
 */
export const recordCampaignOfferOutcome = Effect.fn(
  "recordCampaignOfferOutcome"
)(function* (input: {
  readonly sendId: CampaignSendId;
  readonly customerIds: readonly DotyposCustomerId[];
  readonly outcome: Exclude<EmailDeliveryOutcome, "pending">;
}) {
  if (input.customerIds.length === 0) return;
  const { db } = yield* WorkspaceTransaction;
  const discounts = yield* EmailDiscountValues;
  const previous = {
    delivering: ["pending"],
    accepted: ["delivering", "uncertain"],
    uncertain: ["delivering"],
    "definitively-unsent": ["pending", "delivering"],
  } satisfies Record<typeof input.outcome, EmailDeliveryOutcome[]>;
  const updated = yield* db
    .update(emailPreparations)
    .set({ deliveryOutcome: input.outcome })
    .where(
      and(
        eq(emailPreparations.sendId, input.sendId),
        inArray(emailPreparations.dotyposCustomerId, [...input.customerIds]),
        inArray(emailPreparations.deliveryOutcome, previous[input.outcome]),
        input.outcome === "definitively-unsent"
          ? exists(
              db
                .select({ id: emailCampaignRecipients.sendId })
                .from(emailCampaignRecipients)
                .where(
                  and(
                    eq(
                      emailCampaignRecipients.sendId,
                      emailPreparations.sendId
                    ),
                    eq(
                      emailCampaignRecipients.dotyposCustomerId,
                      emailPreparations.dotyposCustomerId
                    ),
                    inArray(emailCampaignRecipients.status, [
                      "failed",
                      "skipped",
                    ])
                  )
                )
            )
          : undefined
      )
    )
    .returning({ id: emailPreparations.id });
  if (input.outcome === "definitively-unsent") {
    yield* Effect.forEach(
      updated,
      ({ id }) =>
        discounts
          .disableUnsent(id)
          .pipe(
            Effect.catchTag("EmailDiscountValueUnavailable", (cause) =>
              Effect.die(cause)
            )
          ),
      { discard: true }
    );
  }
});

export const campaignOfferPreparationLayers = <E, R>(
  customers: Layer.Layer<CustomerValues, E, R>
) => {
  const persistence = Layer.mergeAll(
    EmailPersistence.Default,
    EmailRecipientPersistence.Default
  );
  const discounts = EmailDiscountValues.Default.pipe(
    Layer.provide(persistence)
  );
  return Layer.mergeAll(
    persistence,
    discounts,
    EmailRecipientPreparation.Default.pipe(
      Layer.provide(Layer.mergeAll(persistence, discounts, customers))
    )
  );
};
