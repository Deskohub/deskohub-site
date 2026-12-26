"use server";

import { Duration, Effect, Layer, Option, Schema, Struct } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { WorkspaceFeatureFlagService } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { type Locale, locales } from "@/features/i18n";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import { type OrderId, orderIdSchema } from "@/features/order";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { passesBackend } from "@/shared/rpc/workspace-backend-preview.server";
import type { ResolveIssuedActionLocale } from "@/shared/utils/action-middleware/locale";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { readOwnedPassPurchaseOrderLocale } from "./backend/entry-pack-order";
import { readEntryPackPaymentDisclosure } from "./backend/entry-pack-purchase";
import {
  beginEntryPackCheckoutWithTransport,
  beginUnlimitedCheckoutWithTransport,
  payPassCheckoutWithTransport,
  repricePassCheckoutWithTransport,
  unlimitedPurchaseLayer,
} from "./backend/pass-checkout-transport.server";
import { unlimitedPassStartDatesWithTransport } from "./backend/passes-transport.server";
import { readUnlimitedPassPaymentDisclosure } from "./backend/unlimited-pass-purchase";
import {
  beginEntryPackCheckoutSchema,
  payEntryPackCheckoutSchema,
  repriceEntryPackCheckoutSchema,
} from "./entry-pack-checkout";
import {
  missingUnlimitedGiftRecipientName,
  unlimitedGiftRecipientNameSchema,
} from "./pass-purchase-details";
import {
  type UnlimitedAutoRenewalDisclosure,
  unlimitedAutoRenewalAuthorizationSchema,
} from "./unlimited-auto-renewal";
import { unlimitedPassSelectionSchema } from "./unlimited-pass";
import { unlimitedCheckoutPredecessorLimit } from "./unlimited-pass-checkout";

const unlimitedCheckoutPredecessorsSchema = Schema.Array(orderIdSchema).check(
  Schema.isMaxLength(unlimitedCheckoutPredecessorLimit)
);

const readActionOrder = Schema.decodeUnknownOption(
  Schema.Struct({ orderId: orderIdSchema })
);

/**
 * A pass order's language, which its messages use. This deployment reads it
 * only from its own database; through the backend the request's language
 * words the response, and the disclosure carries the order's own.
 */
const resolveIssuedLocale =
  (product: "entry-pack" | "unlimited"): ResolveIssuedActionLocale =>
  async (clientInput) => {
    const order = readActionOrder(clientInput);
    if (Option.isNone(order)) return undefined;

    return Effect.gen(function* () {
      const { transport } = yield* passesBackend;
      if (transport !== "local") return undefined;
      return yield* readOwnedPassPurchaseOrderLocale(
        order.value.orderId,
        product
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(WorkspaceDatabase.Default, CurrentCustomerAccount.Live)
      ),
      runWorkspaceEffectOrElse("passes.action-order-locale", {
        boundary: "action",
        failureCode: "entry_pack_order_locale_unavailable",
        orElse: () => undefined,
      })
    );
  };

type PassProductKind = "entry-pack" | "unlimited";

type Disclosure = {
  readonly locale: Locale;
  readonly earlyStartRequired: boolean;
  readonly renewal?: Omit<UnlimitedAutoRenewalDisclosure, "nextRenewalOn"> & {
    readonly nextRenewalOn: string;
  };
};

/** The disclosure a checkout shows, worded in the purchase's language. */
const formatDisclosure = (
  product: PassProductKind,
  { locale, earlyStartRequired, renewal }: Disclosure
) =>
  (product === "entry-pack"
    ? readEntryPackPaymentDisclosure(locale, earlyStartRequired)
    : readUnlimitedPassPaymentDisclosure(
        locale,
        earlyStartRequired,
        renewal && {
          ...renewal,
          nextRenewalOn: plainDateStringSchema.make(renewal.nextRenewalOn),
        }
      )
  ).pipe(Effect.provide(PublishedPaymentDocumentsLive));

const orderId = (value: string) => orderIdSchema.make(value);
const plainDate = (value: string) => plainDateStringSchema.make(value);

const beginAction = defineWorkspaceAction(
  {
    operation: "passes.begin-entry-pack-checkout",
    schema: (locale) =>
      Schema.toStandardSchemaV1(beginEntryPackCheckoutSchema(locale)),
    deadline: checkoutSubmitDeadline,
    logInput: false,
  },
  Effect.fnUntraced(function* (input) {
    const result = yield* beginEntryPackCheckoutWithTransport(input);
    switch (result.status) {
      case "ready":
        return {
          ...result,
          disclosure: yield* formatDisclosure("entry-pack", result.disclosure),
        };
      case "terms_changed":
        return {
          status: result.status,
          disclosure: yield* formatDisclosure("entry-pack", result.disclosure),
        };
      default:
        return result;
    }
  })
);

const makeRepriceAction = (productKind: PassProductKind) =>
  defineWorkspaceAction(
    {
      operation: `passes.reprice-${productKind}-checkout`,
      resolveIssuedLocale: resolveIssuedLocale(productKind),
      schema: Schema.toStandardSchemaV1(repriceEntryPackCheckoutSchema),
      deadline: checkoutSubmitDeadline,
      logInput: false,
    },
    Effect.fnUntraced(function* (input) {
      const result = yield* repricePassCheckoutWithTransport({
        locale: input.locale,
        orderId: input.orderId,
        productKind,
        displayedPriceFingerprint: input.displayedPriceFingerprint,
        ...(input.submittedCode !== undefined && {
          submittedCode: input.submittedCode,
        }),
      });
      return result.status === "terms_changed"
        ? {
            status: result.status,
            disclosure: yield* formatDisclosure(productKind, result.disclosure),
          }
        : result;
    })
  );

const makePayAction = (productKind: PassProductKind) =>
  defineWorkspaceAction(
    {
      operation: `passes.pay-${productKind}`,
      resolveIssuedLocale: resolveIssuedLocale(productKind),
      schema: Schema.toStandardSchemaV1(
        Schema.Struct({
          ...payEntryPackCheckoutSchema.fields,
          unlimitedEarlyStartAccepted: Schema.optionalKey(Schema.Boolean),
          renewalAuthorization: Schema.optionalKey(
            unlimitedAutoRenewalAuthorizationSchema
          ),
        })
      ),
      deadline: checkoutSubmitDeadline,
      logInput: false,
    },
    Effect.fnUntraced(function* (input) {
      const result = yield* payPassCheckoutWithTransport({
        ...input,
        productKind,
      });
      return result.status === "terms_changed"
        ? {
            status: result.status,
            disclosure: yield* formatDisclosure(productKind, result.disclosure),
          }
        : result;
    })
  );

const repriceAction = makeRepriceAction("entry-pack");
const payAction = makePayAction("entry-pack");
const repriceUnlimitedAction = makeRepriceAction("unlimited");
const payUnlimitedAction = makePayAction("unlimited");

/** An Unlimited checkout link names its orders and dates as this deployment types them. */
const unlimitedHandoff = (handoff: {
  readonly token: string;
  readonly orderId: string;
  readonly predecessorOrderIds: readonly string[];
}) => ({
  token: handoff.token,
  orderId: orderId(handoff.orderId),
  predecessorOrderIds: handoff.predecessorOrderIds.map(orderId),
});

const retiredOrders = (result: {
  readonly retiredPredecessorOrderIds?: readonly string[];
}) => ({
  retiredPredecessorOrderIds: (result.retiredPredecessorOrderIds ?? []).map(
    orderId
  ),
});

const beginUnlimitedAction = defineWorkspaceAction(
  {
    operation: "passes.begin-unlimited-checkout",
    schema: (locale) =>
      Schema.toStandardSchemaV1(
        Schema.Struct({
          ...Struct.omit(beginEntryPackCheckoutSchema(locale).fields, [
            "product",
          ]),
          selection: unlimitedPassSelectionSchema,
          renewsPassId: Schema.optionalKey(orderIdSchema),
          autoRenew: Schema.optionalKey(Schema.Literal(true)),
          recipientName: Schema.optionalKey(
            unlimitedGiftRecipientNameSchema(locale)
          ),
          supersedeOrderId: Schema.optionalKey(orderIdSchema),
          supersedeOrderIds: Schema.optionalKey(
            unlimitedCheckoutPredecessorsSchema
          ),
          legacyPredecessorOrderIds: Schema.optionalKey(
            unlimitedCheckoutPredecessorsSchema
          ),
        }).check(
          Schema.makeFilter((input) =>
            input.holderEmail?.toLowerCase() === input.buyerEmail.toLowerCase()
              ? undefined
              : missingUnlimitedGiftRecipientName(input, locale)
          )
        )
      ),
    deadline: Duration.seconds(180),
    logInput: false,
  },
  Effect.fnUntraced(function* (input) {
    const result = yield* beginUnlimitedCheckoutWithTransport(input);
    switch (result.status) {
      case "handoff_updated":
        return {
          status: result.status,
          handoff: unlimitedHandoff(result.handoff),
        };
      case "ready":
        return {
          ...result,
          ...retiredOrders(result),
          selection: input.selection,
          validFrom: plainDate(result.validFrom),
          disclosure: yield* formatDisclosure("unlimited", result.disclosure),
        };
      case "capacity_unavailable":
      case "draft_voided":
        return {
          status: result.status,
          blockingDates: result.blockingDates.map(plainDate),
          ...(result.handoff && { handoff: unlimitedHandoff(result.handoff) }),
          ...retiredOrders(result),
        };
      case "terms_changed":
        return {
          status: result.status,
          disclosure: yield* formatDisclosure("unlimited", result.disclosure),
          ...retiredOrders(result),
        };
      case "status":
        return {
          status: result.status,
          statusPath: result.statusPath,
          ...retiredOrders(result),
        };
      case "signed_out":
        // A signed-out buyer's Continue retired nothing.
        return { status: result.status, retiredPredecessorOrderIds: [] };
      default:
        return { ...result, ...retiredOrders(result) };
    }
  })
);

const unlimitedAvailabilityAction = defineWorkspaceAction(
  {
    operation: "passes.unlimited-start-dates",
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({
        locale: Schema.Literals(locales),
        startsOn: Schema.optionalKey(plainDateStringSchema),
        supersedeOrderId: Schema.optionalKey(orderIdSchema),
        supersedeOrderIds: Schema.optionalKey(
          Schema.Array(orderIdSchema).check(
            Schema.isMaxLength(unlimitedCheckoutPredecessorLimit + 1)
          )
        ),
      })
    ),
    deadline: Duration.seconds(18),
    logInput: false,
  },
  Effect.fnUntraced(
    function* (input: {
      readonly locale: Locale;
      readonly startsOn?: typeof plainDateStringSchema.Type;
      readonly supersedeOrderId?: OrderId;
      readonly supersedeOrderIds?: readonly OrderId[];
    }) {
      const flags = yield* WorkspaceFeatureFlagService;
      if (!(yield* flags.isEnabled("cowork_passes")))
        return { status: "unavailable" as const };
      const predecessorOrderIds = new Set(input.supersedeOrderIds);
      if (input.supersedeOrderId)
        predecessorOrderIds.add(input.supersedeOrderId);
      return yield* unlimitedPassStartDatesWithTransport({
        locale: input.locale,
        ...(input.startsOn && { startsOn: input.startsOn }),
        predecessorOrderIds,
      });
    },
    Effect.provide(
      Layer.merge(unlimitedPurchaseLayer, WorkspaceFeatureFlagService.Default)
    )
  )
);

export const beginEntryPackCheckout: typeof beginAction = async (...args) =>
  await beginAction(...args);
export const repriceEntryPackCheckout: typeof repriceAction = async (...args) =>
  await repriceAction(...args);
export const payEntryPackCheckout: typeof payAction = async (...args) =>
  await payAction(...args);
export const beginUnlimitedCheckout: typeof beginUnlimitedAction = async (
  ...args
) => await beginUnlimitedAction(...args);
export const repriceUnlimitedCheckout: typeof repriceUnlimitedAction = async (
  ...args
) => await repriceUnlimitedAction(...args);
export const payUnlimitedCheckout: typeof payUnlimitedAction = async (
  ...args
) => await payUnlimitedAction(...args);
export const getUnlimitedCheckoutAvailability: typeof unlimitedAvailabilityAction =
  async (...args) => await unlimitedAvailabilityAction(...args);
