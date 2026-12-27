import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/legal-document-version";
import { supportsUnlimitedAutoRenewalTerms } from "@deskohub/workspace-domain/features/legal/unlimited-auto-renewal-terms";
import { Effect, Layer } from "effect";
import {
  type PaymentSubmitDocumentSet,
  PaymentSubmitDocuments,
} from "../checkout/backend/checkout/payment-submit-documents";

type SuppliedDocumentSet = Pick<
  PaymentSubmitDocumentSet,
  "termsAndConditions" | "operatingRules"
> & { readonly locale: Locale };

/**
 * Whether the terms a page showed can carry automatic renewal. Only the
 * published version without its terms can't: a version this deployment
 * doesn't know comes from a website a release behind or ahead of it.
 */
const coversAutoRenewal = ({
  locale,
  termsAndConditions,
}: SuppliedDocumentSet) =>
  supportsUnlimitedAutoRenewalTerms(locale) &&
  termsAndConditions.hash !==
    getLegalDocumentVersion(locale, "terms-and-conditions");

/**
 * The payment documents the website showed, which a pass purchase accepts.
 * Automatic renewal is offered only while its release is open and the shown
 * terms cover it, so a page can't offer what the release withholds, nor a
 * release what the buyer's terms don't mention.
 */
export const suppliedPaymentDocuments = (
  sets: readonly SuppliedDocumentSet[],
  unlimitedAutoRenewal: boolean
) =>
  Layer.succeed(PaymentSubmitDocuments, {
    forLocale: (locale) => {
      const set = sets.find((entry) => entry.locale === locale);
      return set
        ? Effect.succeed<PaymentSubmitDocumentSet>({
            ...set,
            unlimitedAutoRenewalOffered:
              unlimitedAutoRenewal && coversAutoRenewal(set),
          })
        : Effect.die(`The checkout sent no payment documents for ${locale}.`);
    },
  });
