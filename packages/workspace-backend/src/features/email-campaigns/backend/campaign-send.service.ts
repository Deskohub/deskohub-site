import { type EmailMessage, EmailServiceTag } from "@deskohub/email";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import { reportVerdict } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AudienceFilter } from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import type {
  CampaignConfirmationCode,
  CampaignId,
  CampaignSendId,
} from "@deskohub/workspace-domain/features/email-campaigns/campaign-identifiers";
import {
  CampaignAudienceMissing,
  CampaignAudienceNotFound,
  type CampaignConfirmationRejected,
  CampaignContentMissing,
  type CampaignDeliveryMismatch,
  CampaignDeliveryQueueFailed,
  CampaignEmailDeliveryFailed,
  type CampaignEmailNotConfigured,
  CampaignFallbackContentMissing,
  CampaignNoRecipients,
  type CampaignNotFound,
  type CampaignNotRetryable,
  CampaignReadOnly,
  type CampaignRecipientResolutionError,
  CampaignRecipientsChanged,
  type CampaignRecipientsOutsideTestDomain,
  type CampaignSigningKeyInvalid,
  CampaignTestRecipientInvalid,
} from "@deskohub/workspace-domain/features/email-campaigns/errors";
import { reservationContactEmailSchema } from "@deskohub/workspace-domain/features/reservation/reservation-contact";
import type { WorkspaceUrlConfigError } from "@deskohub/workspace-domain/shared/deployment/workspace-url";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  campaignContentCoversAudience,
  campaignContentLocaleOrder,
  campaignContentLocales,
} from "@deskohub/workspace-email-body/features/email-campaigns/recipient-locale";
import { NodeCrypto } from "@effect/platform-node";
import { eq } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Array as Arr,
  type Config,
  Context,
  Effect,
  Layer,
  Match,
  Option,
  type PlatformError,
  Schema,
} from "effect";
import type { SqlError } from "effect/sql";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  type CampaignAudienceRow,
  type CampaignRow,
  emailCampaignAudiences,
} from "../../../db/schema";
import { WorkspaceServerAnalyticsLayer } from "../../../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../../../shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "../../../shared/backend/config/email.config";
import { QueuePublisher } from "../../../shared/backend/queue/queue-publisher";
import { CampaignEmailOccasion, campaignEmailMessage } from "../campaign-email";
import { ensureCampaignRecipientsAllowed } from "../recipient-domain-guard";
import { AudienceFactsService } from "./audience-facts.service";
import { CampaignService } from "./campaign.service";
import { CampaignAudienceService } from "./campaign-audience.service";
import { CampaignCandidateRepository } from "./campaign-candidate.repository";
import { CampaignConfirmationCodeService } from "./campaign-confirmation-code.service";
import { CampaignEmailConfig } from "./campaign-email.config";
import {
  resolveCampaignContentHash,
  verifyCampaignRecipientPreviewToken,
} from "./campaign-preview-token";
import {
  type CampaignEmailPublication,
  getCampaignEmailPublication,
  isOnceCampaignLanguageEligible,
  sampleCampaignEmailContent,
  writtenCampaignContent,
} from "./campaign-published-email";
import { CampaignRecipientService } from "./campaign-recipient.service";
import { CampaignSendQueueService } from "./campaign-send-queue.service";
import {
  type CampaignSendFreeze,
  OnceCampaignLifecycle,
} from "./once-campaign-lifecycle";

type DatabaseError = EffectDrizzleQueryError | SqlError.SqlError;

type CampaignTestSend = {
  /** The admin inbox first, then the typed addresses. */
  readonly recipients: readonly string[];
  /** The locales with content; every recipient got one email per locale. */
  readonly locales: readonly Locale[];
  readonly codeExpiresAt: Temporal.Instant;
};

type CampaignSendStarted = {
  readonly sendId: CampaignSendId;
  readonly recipientCount: number;
};

type CampaignRetryStarted = {
  readonly sendId: CampaignSendId;
  readonly retriedCount: number;
};

/** A send stays `sending` until its queued delivery is through. */
const reportDelivering = () => reportVerdict("pending");

/**
 * Campaign email or signing configuration a sending operation can't run
 * without. The live service builds its capabilities per operation, so only
 * sending operations report it.
 */
export type CampaignSendingSetupError =
  | CampaignEmailNotConfigured
  | CampaignSigningKeyInvalid
  | Config.ConfigError
  | Schema.SchemaError;

export interface ICampaignSendService {
  /**
   * Mails every recipient (the admin inbox first) one `[TEST]` email per
   * locale with content. Each carries a new confirmation code bound to the
   * current content, which supersedes earlier codes. Test emails aren't
   * campaign deliveries. Content must cover the campaign's current
   * audience, as for the real send.
   */
  readonly testSend: (input: {
    readonly campaignId: CampaignId;
    readonly extraRecipients: readonly string[];
  }) => Effect.Effect<
    CampaignTestSend,
    | CampaignNotFound
    | CampaignDeliveryMismatch
    | CampaignReadOnly
    | CampaignTestRecipientInvalid
    | CampaignRecipientsOutsideTestDomain
    | CampaignContentMissing
    | CampaignFallbackContentMissing
    | CampaignEmailDeliveryFailed
    | WorkspaceUrlConfigError
    | PlatformError.PlatformError
    | DatabaseError
    | CampaignSendingSetupError
  >;
  /**
   * Locks the campaign and audience, checks coverage, resolves live
   * recipients, verifies `confirmedPreviewToken` when passed, confirms the
   * code, and freezes the recipients with the audience snapshot all in one
   * transaction, then queues the delivery. A coverage, resolution, stale
   * preview, or guard failure leaves the code and the Draft untouched.
   */
  readonly send: (input: {
    readonly campaignId: CampaignId;
    readonly confirmationCode: string;
    readonly confirmedPreviewToken?: string;
  }) => Effect.Effect<
    CampaignSendStarted,
    | CampaignNotFound
    | CampaignDeliveryMismatch
    | CampaignReadOnly
    | CampaignConfirmationRejected
    | CampaignAudienceMissing
    | CampaignAudienceNotFound
    | CampaignFallbackContentMissing
    | CampaignRecipientResolutionError
    | CampaignRecipientsOutsideTestDomain
    | CampaignRecipientsChanged
    | CampaignNoRecipients
    | CampaignDeliveryQueueFailed
    | DatabaseError
    | CampaignSendingSetupError
  >;
  /**
   * Queues a new delivery attempt for a Failed campaign's recipients that
   * are still pending or failed. `unconfirmed` recipients may already have
   * the email, so they're mailed again only with `includeUnconfirmed`.
   * Sent, delivered, bounced, complained, and skipped recipients never are.
   */
  readonly retryUndelivered: (input: {
    readonly campaignId: CampaignId;
    readonly includeUnconfirmed?: boolean;
  }) => Effect.Effect<
    CampaignRetryStarted,
    | CampaignNotFound
    | CampaignDeliveryMismatch
    | CampaignNotRetryable
    | CampaignDeliveryQueueFailed
    | DatabaseError
    | CampaignSendingSetupError
  >;
}

/** Test sends, the confirmed real send, and retries of a failed send. */
export class CampaignSendService extends Context.Service<
  CampaignSendService,
  ICampaignSendService
>()("@deskohub-workspace/email-campaigns/CampaignSendService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const campaigns = yield* CampaignService;
      const audiences = yield* CampaignAudienceService;
      const recipientResolution = yield* CampaignRecipientService;
      const confirmation = yield* CampaignConfirmationCodeService;
      const config = yield* CampaignEmailConfig;
      const email = yield* EmailServiceTag;
      const queue = yield* CampaignSendQueueService;

      const getDraft = (campaignId: CampaignId) =>
        campaigns.getOnce(campaignId).pipe(
          Effect.flatMap((campaign) =>
            Match.value(campaign.status).pipe(
              Match.when("draft", () => Effect.succeed(campaign)),
              Match.orElse((status) =>
                Effect.fail(new CampaignReadOnly({ campaignId, status }))
              )
            )
          )
        );

      /** The admin inbox first, then each typed address once. */
      const testRecipients = (extraRecipients: readonly string[]) =>
        Effect.forEach(extraRecipients, (address) =>
          Schema.decodeUnknownEffect(reservationContactEmailSchema)(
            address
          ).pipe(
            Effect.mapError(
              () => new CampaignTestRecipientInvalid({ email: address })
            )
          )
        ).pipe(
          Effect.map((typed) =>
            Arr.dedupeWith(
              [config.adminInbox, ...typed],
              (a, b) => a.toLowerCase() === b.toLowerCase()
            )
          )
        );

      const ensureRecipientsAllowed = (emails: readonly string[]) =>
        ensureCampaignRecipientsAllowed({
          deploymentEnvironment: config.deploymentEnvironment,
          emails,
        });

      /** The locales the campaign has content for, in content order. */
      const requireContentLocales = (campaign: CampaignRow) =>
        Effect.succeed(campaignContentLocales(campaign.content)).pipe(
          Effect.filterOrFail(
            (contentLocales) => contentLocales.length > 0,
            () => new CampaignContentMissing({ campaignId: campaign.id })
          )
        );

      const testPublication = Effect.fn("CampaignSendService.testPublication")(
        function* (campaign: CampaignRow) {
          if (!campaign.emailId) return undefined;
          const publication = yield* getCampaignEmailPublication(
            db,
            campaign.emailId
          );
          if (
            !publication ||
            campaign.purpose !== publication.document.purpose ||
            campaign.templateKey !== publication.document.templateKey ||
            Object.keys(campaign.content).length > 0
          ) {
            return yield* new CampaignContentMissing({
              campaignId: campaign.id,
            });
          }
          return publication;
        }
      );
      type Publication = Effect.Success<ReturnType<typeof testPublication>>;

      /**
       * The filter of the campaign's current audience. A campaign without
       * one, or whose audience is gone, counts as unrestricted.
       */
      const currentAudienceFilter = (campaign: CampaignRow) =>
        Option.fromNullishOr(campaign.audienceId).pipe(
          Option.map((audienceId) =>
            audiences
              .get(audienceId)
              .pipe(Effect.map((audience) => audience.filter))
          ),
          Effect.transposeOption,
          Effect.catchTag("CampaignAudienceNotFound", () => Effect.succeedNone)
        );

      const ensureContentCoversAudience = (input: {
        readonly campaign: CampaignRow;
        readonly publication?:
          | Pick<CampaignEmailPublication, "document">
          | undefined;
        readonly audienceFilter: Option.Option<AudienceFilter>;
      }) =>
        writtenContent(input.campaign, input.publication).pipe(
          Effect.filterOrFail(
            Option.match({
              // Publishing already requires a language every recipient reaches.
              onNone: () => true,
              onSome: (content) =>
                campaignContentCoversAudience({
                  content,
                  audienceFilter: input.audienceFilter,
                }),
            }),
            () =>
              new CampaignFallbackContentMissing({
                campaignId: input.campaign.id,
              })
          ),
          Effect.asVoid
        );

      /** The campaign's texts: its own, or those of its written library email. */
      const writtenContent = (
        campaign: CampaignRow,
        publication?: Pick<CampaignEmailPublication, "document"> | undefined
      ) => {
        if (campaign.emailId === null) {
          return Effect.succeedSome(campaign.content);
        }
        if (publication !== undefined) {
          return Effect.succeed(writtenCampaignContent(publication.document));
        }
        return getCampaignEmailPublication(db, campaign.emailId).pipe(
          Effect.map((resolved) =>
            Option.fromUndefinedOr(resolved).pipe(
              Option.flatMap(({ document }) => writtenCampaignContent(document))
            )
          )
        );
      };

      const issueTestCode = (campaign: CampaignRow, publication: Publication) =>
        confirmation
          .issue({
            campaignId: campaign.id,
            contentHash: resolveCampaignContentHash(campaign, publication),
          })
          .pipe(
            // Preview inboxes are Console-only, so the code is read here.
            Effect.tap((issued) =>
              Effect.logInfo("Campaign test send confirmation code", {
                campaignId: campaign.id,
                confirmationCode: issued.code,
              }).pipe(
                Effect.when(
                  Effect.succeed(config.deploymentEnvironment !== "production")
                )
              )
            )
          );

      /**
       * One `[TEST]` email per recipient and content locale, each with the
       * new code. All are rendered before any is sent.
       */
      const testEmails = (input: {
        readonly campaign: CampaignRow;
        readonly recipients: readonly string[];
        readonly contentLocales: readonly Locale[];
        readonly issued: { readonly code: CampaignConfirmationCode };
        readonly publication: Publication;
      }) =>
        Effect.forEach(input.recipients, (to) =>
          Effect.forEach(
            input.contentLocales,
            Effect.fnUntraced(function* (locale) {
              const content = input.publication
                ? yield* sampleCampaignEmailContent(
                    input.publication.document,
                    locale
                  ).pipe(
                    Effect.mapError(
                      (cause) => new CampaignEmailDeliveryFailed({ cause })
                    )
                  )
                : yield* Effect.fromOption(
                    Option.fromUndefinedOr(input.campaign.content[locale])
                  ).pipe(
                    Effect.mapError(
                      () =>
                        new CampaignContentMissing({
                          campaignId: input.campaign.id,
                        })
                    )
                  );
              return yield* campaignEmailMessage({
                templateKey: input.campaign.templateKey,
                locale,
                content,
                occasion: CampaignEmailOccasion.Test({
                  to,
                  purpose: input.campaign.purpose,
                  code: input.issued.code,
                }),
                sender: config,
                deploymentEnvironment: config.deploymentEnvironment,
              });
            })
          )
        ).pipe(
          Effect.map(Arr.flatten),
          Effect.catchTag("EmailServiceError", (cause) =>
            Effect.fail(new CampaignEmailDeliveryFailed({ cause }))
          )
        );

      const mailTestEmails = (input: {
        readonly emails: readonly EmailMessage[];
      }) =>
        Effect.forEach(input.emails, (message) => email.send(message)).pipe(
          Effect.mapError((cause) => new CampaignEmailDeliveryFailed({ cause }))
        );

      const lockAssignedAudience = Effect.fn(
        "CampaignSendService.lockAssignedAudience"
      )(function* (campaign: CampaignRow) {
        if (campaign.audienceId === null) {
          return yield* new CampaignAudienceMissing({
            campaignId: campaign.id,
          });
        }
        const { db: txDb } = yield* WorkspaceTransaction;
        const [audience] = yield* txDb
          .select()
          .from(emailCampaignAudiences)
          .where(eq(emailCampaignAudiences.id, campaign.audienceId))
          .for("share");
        if (!audience) {
          return yield* new CampaignAudienceNotFound({
            audienceId: campaign.audienceId,
          });
        }
        return audience;
      });

      /**
       * Resolves the audience's reachable recipients inside the send
       * transaction and guards non-production domains.
       */
      const resolveLiveSendRecipients = (input: {
        readonly campaign: CampaignRow;
        readonly audience: CampaignAudienceRow;
        readonly publication: CampaignEmailPublication | undefined;
      }) =>
        recipientResolution
          .resolve({
            purpose: input.campaign.purpose,
            filter: input.audience.filter,
            eligibleLocale: (locale) =>
              isOnceCampaignLanguageEligible(input.publication, locale),
          })
          .pipe(
            Effect.map(({ recipients }) =>
              recipients.filter(({ locale }) =>
                isOnceCampaignLanguageEligible(input.publication, locale)
              )
            ),
            Effect.tap((recipients) =>
              recipients.length > 0
                ? ensureRecipientsAllowed(
                    recipients.map((recipient) => recipient.email)
                  )
                : Effect.void
            )
          );

      /** Hands an attempt to the queue; a failure leaves the campaign Failed. */
      const enqueueOrFail = Effect.fn("CampaignSendService.enqueueOrFail")(
        function* (input: {
          readonly campaignId: CampaignId;
          readonly sendId: CampaignSendId;
          readonly deliveryAttempt: number;
        }) {
          yield* queue
            .enqueue({
              sendId: input.sendId,
              deliveryAttempt: input.deliveryAttempt,
            })
            .pipe(
              Effect.catchTag("CampaignSendQueueError", (cause) =>
                currentInstant.pipe(
                  Effect.flatMap((updatedAt) =>
                    transaction(
                      OnceCampaignLifecycle.abandon({
                        campaignId: input.campaignId,
                        sendId: input.sendId,
                        deliveryAttempt: input.deliveryAttempt,
                        now: updatedAt,
                      })
                    )
                  ),
                  Effect.andThen(
                    Effect.fail(
                      new CampaignDeliveryQueueFailed({
                        campaignId: input.campaignId,
                        cause,
                      })
                    )
                  )
                )
              )
            );
        }
      );

      return {
        testSend: Effect.fn("CampaignSendService.testSend")((input) =>
          Effect.succeed(input).pipe(
            Effect.bind("campaign", ({ campaignId }) => getDraft(campaignId)),
            Effect.bind("recipients", ({ extraRecipients }) =>
              testRecipients(extraRecipients)
            ),
            Effect.tap(({ recipients }) => ensureRecipientsAllowed(recipients)),
            Effect.bind("publication", ({ campaign }) =>
              testPublication(campaign)
            ),
            Effect.bind("contentLocales", ({ campaign, publication }) =>
              publication
                ? Effect.succeed(
                    campaignContentLocaleOrder.filter((locale) =>
                      Object.hasOwn(publication.document.translations, locale)
                    )
                  )
                : requireContentLocales(campaign)
            ),
            Effect.bind("audienceFilter", ({ campaign }) =>
              currentAudienceFilter(campaign)
            ),
            Effect.tap(ensureContentCoversAudience),
            Effect.bind("issued", ({ campaign, publication }) =>
              issueTestCode(campaign, publication)
            ),
            Effect.bind("emails", testEmails),
            Effect.tap(mailTestEmails),
            Effect.map(
              ({ recipients, contentLocales, issued }): CampaignTestSend => ({
                recipients,
                locales: contentLocales,
                codeExpiresAt: issued.expiresAt,
              })
            )
          )
        ),

        send: Effect.fn("CampaignSendService.send")((input) =>
          getDraft(input.campaignId).pipe(
            Effect.flatMap(() =>
              confirmation.confirmPrepared({
                campaignId: input.campaignId,
                code: input.confirmationCode,
                prepare: Effect.fnUntraced(function* ({
                  campaign,
                  publication,
                  contentHash,
                }) {
                  const audience = yield* lockAssignedAudience(campaign);
                  yield* ensureContentCoversAudience({
                    campaign,
                    publication,
                    audienceFilter: Option.some(audience.filter),
                  });
                  const recipients = yield* resolveLiveSendRecipients({
                    campaign,
                    audience,
                    publication,
                  });
                  if (input.confirmedPreviewToken !== undefined) {
                    const matches = yield* verifyCampaignRecipientPreviewToken(
                      {
                        campaignId: campaign.id,
                        campaignTitle: campaign.title,
                        campaignPurpose: campaign.purpose,
                        contentHash,
                        audienceId: audience.id,
                        audienceTitle: audience.title,
                        audienceFilter: audience.filter,
                        recipients,
                      },
                      input.confirmedPreviewToken
                    );
                    if (!matches) {
                      return yield* new CampaignRecipientsChanged({
                        campaignId: campaign.id,
                        recipientCount: recipients.length,
                      });
                    }
                  }
                  if (recipients.length === 0) {
                    return yield* new CampaignNoRecipients({
                      campaignId: campaign.id,
                    });
                  }
                  return {
                    audienceId: audience.id,
                    audienceFilter: audience.filter,
                    recipients: recipients.map(
                      ({ dotyposCustomerId, locale }) => ({
                        dotyposCustomerId,
                        locale,
                      })
                    ),
                  } satisfies CampaignSendFreeze;
                }),
              })
            ),
            Effect.tap(({ sendId }) =>
              enqueueOrFail({
                campaignId: input.campaignId,
                sendId,
                deliveryAttempt: 1,
              })
            ),
            Effect.tap(reportDelivering),
            Effect.map(
              ({ sendId, recipientCount }): CampaignSendStarted => ({
                sendId,
                recipientCount,
              })
            )
          )
        ),

        retryUndelivered: Effect.fn("CampaignSendService.retryUndelivered")(
          ({ campaignId, includeUnconfirmed = false }) =>
            currentInstant.pipe(
              Effect.flatMap((now) =>
                transaction(
                  OnceCampaignLifecycle.retry({
                    campaignId,
                    includeUnconfirmed,
                    now,
                  })
                )
              ),
              Effect.tap(({ sendId, deliveryAttempt }) =>
                enqueueOrFail({ campaignId, sendId, deliveryAttempt })
              ),
              Effect.tap(reportDelivering),
              Effect.map(
                ({ sendId, retriedCount }): CampaignRetryStarted => ({
                  sendId,
                  retriedCount,
                })
              )
            )
        ),
      } satisfies ICampaignSendService;
    })
  );

  /**
   * Builds `layer` when an operation runs instead of with the runtime that
   * provides this service, so a setup failure fails only that operation,
   * with its typed {@link CampaignSendingSetupError}. Layers the runtime
   * already built, such as the database, are reused through its memo map.
   */
  static perOperation = (
    layer: Layer.Layer<CampaignSendService, CampaignSendingSetupError>
  ) => Layer.sync(CampaignSendService, () => provideOnEachOperation(layer));

  /**
   * Builds the sending capabilities per operation, so a deployment without
   * campaign email or signing configuration fails only the sending
   * operations, and every endpoint and page sharing the runtime keeps
   * working.
   */
  static Live = Layer.unwrap(
    Effect.gen(function* () {
      // The runtime's publisher, captured so each operation sends with it.
      const publisher = Layer.succeed(QueuePublisher, yield* QueuePublisher);
      return CampaignSendService.perOperation(
        CampaignSendService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              CampaignService.Default,
              CampaignAudienceService.Default,
              CampaignRecipientService.Default.pipe(
                Layer.provide(AudienceFactsService.Default),
                Layer.provide(
                  Layer.mergeAll(
                    CampaignCandidateRepository.Default,
                    WorkspaceDotyposLayer
                  )
                )
              ),
              CampaignConfirmationCodeService.Default.pipe(
                Layer.provide(NodeCrypto.layer)
              ),
              CampaignEmailConfig.Default,
              CampaignSendQueueService.Default,
              WorkspaceEmailLayer.pipe(
                Layer.provide(WorkspaceServerAnalyticsLayer)
              )
            )
          ),
          Layer.provide(WorkspaceDatabase.Default),
          Layer.provide(publisher)
        )
      );
    })
  );
}

/** Runs each operation against a service built from `layer` for it. */
const provideOnEachOperation = (
  layer: Layer.Layer<CampaignSendService, CampaignSendingSetupError>
): ICampaignSendService => ({
  testSend: (input) =>
    CampaignSendService.pipe(
      Effect.flatMap((sending) => sending.testSend(input)),
      Effect.provide(layer)
    ),
  send: (input) =>
    CampaignSendService.pipe(
      Effect.flatMap((sending) => sending.send(input)),
      Effect.provide(layer)
    ),
  retryUndelivered: (input) =>
    CampaignSendService.pipe(
      Effect.flatMap((sending) => sending.retryUndelivered(input)),
      Effect.provide(layer)
    ),
});
