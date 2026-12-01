import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { paymentProviders } from "../checkout/payment-attempt-states";
import {
  getAdministrationPaymentProviderLabel,
  getProviderValueLabel,
} from "./payment-presentation";

/** What a Nexi operation did, as far as the timeline names it. */
export type ProviderOperationOutcome =
  | "authorized"
  | "executed"
  | "other"
  | "refund"
  | "reversal";

/**
 * The payment event a timeline item records. The Admin UI words it in the
 * route locale; the item's `title` and `description` keep the English the
 * administration API returns.
 */
export type AdministrationPaymentTimelineEvent =
  | {
      readonly source: "payment";
      readonly kind: "attemptStarted";
      readonly attemptId: string;
      readonly provider: (typeof paymentProviders)[number];
    }
  | { readonly source: "payment"; readonly kind: "refundRecorded" }
  | {
      readonly source: "payment";
      readonly kind: "attemptEnded";
      readonly outcome: "abandoned" | "failed" | "unsuccessful";
    }
  | {
      readonly source: "payment";
      readonly kind: "orderCreated";
      readonly estimated: boolean;
    }
  | {
      readonly source: "payment";
      readonly kind: "operationReported";
      readonly outcome: ProviderOperationOutcome;
      readonly operationType?: string;
      readonly operationResult?: string;
      readonly channel?: string;
    };

type OperationReportedEvent = Extract<
  AdministrationPaymentTimelineEvent,
  { readonly kind: "operationReported" }
>;

/** Names an operation the timeline doesn't classify by its type and result. */
const getUnclassifiedOperationCopyTitle = (
  event: OperationReportedEvent,
  locale: Locale
) => {
  if (!event.operationType) {
    return m.administrationPaymentOperationFallback({}, { locale });
  }
  const type = getProviderValueLabel(event.operationType, locale);
  return event.operationResult
    ? m.administrationPaymentTimelineOperationResultTitle(
        {
          result: getProviderValueLabel(event.operationResult, locale),
          type,
        },
        { locale }
      )
    : type;
};

const getOperationCopyTitle = (
  event: OperationReportedEvent,
  locale: Locale
) =>
  event.outcome === "other"
    ? getUnclassifiedOperationCopyTitle(event, locale)
    : {
        authorized: m.administrationPaymentTimelineAuthorizedTitle,
        executed: m.administrationPaymentTimelineExecutedTitle,
        refund: m.administrationPaymentTimelineRefundReportedTitle,
        reversal: m.administrationPaymentTimelineReversalTitle,
      }[event.outcome]({}, { locale });

/** The payment event's title and description in the route locale. */
export const getAdministrationPaymentTimelineCopy = (
  event: AdministrationPaymentTimelineEvent,
  locale: Locale
): { readonly title: string; readonly description: string } => {
  switch (event.kind) {
    case "attemptStarted":
      return {
        title: m.administrationPaymentTimelineStartedTitle({}, { locale }),
        description: m.administrationPaymentTimelineStartedDescription(
          {
            attemptId: event.attemptId,
            provider: getAdministrationPaymentProviderLabel(
              event.provider,
              locale
            ),
          },
          { locale }
        ),
      };
    case "refundRecorded":
      return {
        title: m.administrationPaymentTimelineRefundRecordedTitle(
          {},
          { locale }
        ),
        description: m.administrationPaymentTimelineRefundRecordedDescription(
          {},
          { locale }
        ),
      };
    case "attemptEnded":
      return {
        title: {
          abandoned: m.administrationPaymentTimelineAbandonedTitle,
          failed: m.administrationPaymentTimelineFailedTitle,
          unsuccessful: m.administrationPaymentTimelineUnsuccessfulTitle,
        }[event.outcome]({}, { locale }),
        description:
          event.outcome === "abandoned"
            ? m.administrationPaymentTimelineAbandonedDescription(
                {},
                { locale }
              )
            : m.administrationPaymentTimelineEndedDescription({}, { locale }),
      };
    case "orderCreated":
      return event.estimated
        ? {
            title: m.administrationPaymentTimelineOrderCreatedEstimatedTitle(
              {},
              { locale }
            ),
            description:
              m.administrationPaymentTimelineOrderCreatedEstimatedDescription(
                {},
                { locale }
              ),
          }
        : {
            title: m.administrationPaymentTimelineOrderCreatedTitle(
              {},
              { locale }
            ),
            description: m.administrationPaymentTimelineOrderCreatedDescription(
              {},
              { locale }
            ),
          };
    case "operationReported":
      return {
        title: getOperationCopyTitle(event, locale),
        description: event.channel
          ? m.administrationPaymentTimelineOperationChannelDescription(
              { channel: getProviderValueLabel(event.channel, locale) },
              { locale }
            )
          : m.administrationPaymentTimelineOperationDescription({}, { locale }),
      };
  }
};
