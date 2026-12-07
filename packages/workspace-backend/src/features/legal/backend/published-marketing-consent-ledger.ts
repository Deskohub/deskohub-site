import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { publishedLegalDocumentVersions } from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  MarketingConsentLedger,
  type MarketingConsentRecord,
  type IMarketingConsentLedger as StoredMarketingConsent,
} from "./marketing-consent-ledger";

export interface IPublishedMarketingConsentLedger
  extends Omit<StoredMarketingConsent, "record"> {
  readonly record: (
    input: MarketingConsentRecord
  ) => ReturnType<StoredMarketingConsent["record"]>;
}

/**
 * The marketing consent ledger, recording each choice for the marketing
 * document published in the choice's locale.
 */
export class PublishedMarketingConsentLedger extends Context.Service<
  PublishedMarketingConsentLedger,
  IPublishedMarketingConsentLedger
>()("@deskohub-workspace/legal/MarketingConsentLedger") {
  static forDocument = (documentHash: (locale: Locale) => string) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const ledger = yield* MarketingConsentLedger;
        return {
          ...ledger,
          record: (input) =>
            Effect.suspend(() =>
              ledger.record({
                ...input,
                documentHash: documentHash(input.locale),
              })
            ),
        };
      })
    ).pipe(Layer.provide(MarketingConsentLedger.Default));

  /** Records against the published marketing document, which no preview replaces. */
  static Default = this.forDocument(
    (locale) =>
      publishedLegalDocumentVersions[locale]["marketing-communications"]
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
