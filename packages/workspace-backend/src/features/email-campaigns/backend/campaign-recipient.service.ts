import type { DotyposCustomer, DotyposCustomerId } from "@deskohub/dotypos";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type {
  AudienceCandidate,
  AudienceFacts,
  AudienceFilter,
} from "@deskohub/workspace-domain/features/email-campaigns/audience-filter";
import { CampaignRecipientResolutionError } from "@deskohub/workspace-domain/features/email-campaigns/errors";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { CampaignPurpose } from "@deskohub/workspace-email-body/features/email-campaigns/body/campaign-content";
import { resolveRecipientLocale } from "@deskohub/workspace-email-body/features/email-campaigns/recipient-locale";
import { Context, Effect, Layer, Option, Order, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { hostDotypos } from "../campaign-operation-providers";
import { evaluateAudienceFilter } from "./audience-evaluation";
import {
  type AudienceEvaluationContext,
  type AudienceFactSource,
  AudienceScope,
  audienceEvaluationAt,
  scopedCustomers,
} from "./audience-evaluation-context";
import { AudienceFactsService } from "./audience-facts.service";
import {
  type CampaignCandidateFacts,
  CampaignCandidateRepository,
} from "./campaign-candidate.repository";
import {
  byCustomerId,
  byRecipientPreference,
  campaignMailboxOf,
} from "./campaign-mailbox";
import {
  CampaignEligibilityStage,
  type CampaignUnreachableReason,
  campaignEligibility,
} from "./campaign-reachability";

/** A customer the campaign reaches, with the Dotypos profile email. */
type CampaignRecipient = {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly locale: Locale;
  readonly email: string;
};

/** A customer the audience matches whom the campaign can't reach. */
type CampaignRecipientExclusion = {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly reason: CampaignUnreachableReason;
};

/**
 * Customers sharing one email address (compared trimmed and lowercased). The
 * campaign mails `recipientCustomerId` only.
 */
type CampaignRecipientDuplicate = {
  readonly email: string;
  readonly recipientCustomerId: DotyposCustomerId;
  readonly duplicateCustomerIds: readonly DotyposCustomerId[];
};

type CampaignRecipientResolution = {
  readonly recipients: readonly CampaignRecipient[];
  readonly exclusions: readonly CampaignRecipientExclusion[];
  readonly duplicates: readonly CampaignRecipientDuplicate[];
};

/**
 * What to resolve recipients for. A one-off send passes only the purpose
 * and filter: everyone, evaluated now from live facts. An automation unit
 * narrows the scope to its subjects, evaluates in its own context, and
 * reads the Dotypos facts it fetched.
 */
type CampaignRecipientQuery = {
  readonly purpose: CampaignPurpose;
  readonly filter: AudienceFilter;
  readonly scope?: AudienceScope;
  readonly context?: AudienceEvaluationContext;
  readonly facts?: AudienceFactSource;
  /**
   * Optional per-recipient language gate applied before profile lookup and
   * mailbox deduplication (for personalized marketing publications that skip
   * recipients whose language was not published).
   */
  readonly eligibleLocale?: (locale: Locale) => boolean;
};

export type CampaignRecipientPurposeCounts = {
  readonly totalRecipients: number;
  readonly marketingRecipients: number;
};

export interface ICampaignRecipientService {
  /**
   * Resolves an audience filter to campaign recipients. It never returns a
   * partial list: an unavailable source fails the whole resolution.
   */
  readonly resolve: (
    input: CampaignRecipientQuery
  ) => Effect.Effect<
    CampaignRecipientResolution,
    CampaignRecipientResolutionError
  >;
  /**
   * Counts reachable operational and marketing-consented recipients from one
   * candidate load, one fact resolution, and one Dotypos profile read.
   */
  readonly countByPurpose: (input: {
    readonly filter: AudienceFilter;
  }) => Effect.Effect<
    CampaignRecipientPurposeCounts,
    CampaignRecipientResolutionError
  >;
}

type Candidate = AudienceCandidate & {
  readonly latestReservationAt: Temporal.Instant | null;
  readonly hasActiveMarketingConsent: boolean;
};

type EligibleRecipient = CampaignRecipient & Candidate;

export class CampaignRecipientService extends Context.Service<
  CampaignRecipientService,
  ICampaignRecipientService
>()("@deskohub-workspace/email-campaigns/CampaignRecipientService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const candidates = yield* CampaignCandidateRepository;
      const audienceFacts = yield* AudienceFactsService;

      return {
        resolve: ({
          purpose,
          filter,
          scope = AudienceScope.All(),
          context,
          facts,
          eligibleLocale,
        }: CampaignRecipientQuery) =>
          Effect.Do.pipe(
            Effect.bind("candidates", () =>
              candidates
                .listCandidates({
                  purpose,
                  ...Option.match(
                    Option.fromNullishOr(scopedCustomers(scope)),
                    {
                      onNone: () => ({}),
                      onSome: (ids) => ({ ids }),
                    }
                  ),
                })
                .pipe(
                  Effect.mapError(CampaignRecipientResolutionError.database)
                )
            ),
            Effect.bind("context", () =>
              context === undefined
                ? currentInstant.pipe(Effect.map(audienceEvaluationAt))
                : Effect.succeed(context)
            ),
            Effect.bind("facts", ({ context }) =>
              audienceFacts.resolve({
                filter,
                contexts: [context],
                scope,
                ...(facts && { facts }),
              })
            ),
            Effect.let("localMatches", ({ candidates, context, facts }) =>
              selectLocalMatches({
                candidates,
                filter,
                context,
                facts,
                eligibleLocale,
              })
            ),
            Effect.bind("profiles", ({ localMatches }) =>
              audienceFacts.profiles({
                customers: localMatches.map(
                  ({ dotyposCustomerId }) => dotyposCustomerId
                ),
                ...(facts && { facts }),
              })
            ),
            Effect.map(({ localMatches, profiles, context, facts }) =>
              classifyRecipients({
                localMatches,
                profiles,
                filter,
                context,
                facts,
              })
            ),
            Effect.withSpan("CampaignRecipientService.resolve")
          ),
        countByPurpose: ({ filter }: { readonly filter: AudienceFilter }) =>
          Effect.Do.pipe(
            Effect.bind("candidates", () =>
              candidates
                .listCandidates({ purpose: "operational" })
                .pipe(
                  Effect.mapError(CampaignRecipientResolutionError.database)
                )
            ),
            Effect.bind("context", () =>
              currentInstant.pipe(Effect.map(audienceEvaluationAt))
            ),
            Effect.bind("facts", ({ context }) =>
              audienceFacts.resolve({
                filter,
                contexts: [context],
                scope: AudienceScope.All(),
              })
            ),
            Effect.let("localMatches", ({ candidates, context, facts }) =>
              selectLocalMatches({ candidates, filter, context, facts })
            ),
            Effect.bind("profiles", ({ localMatches }) =>
              audienceFacts.profiles({
                customers: localMatches.map(
                  ({ dotyposCustomerId }) => dotyposCustomerId
                ),
              })
            ),
            Effect.map(({ localMatches, profiles, context, facts }) => {
              const operational = classifyRecipients({
                localMatches,
                profiles,
                filter,
                context,
                facts,
              });
              const marketing = classifyRecipients({
                localMatches: localMatches.filter(
                  ({ hasActiveMarketingConsent }) => hasActiveMarketingConsent
                ),
                profiles,
                filter,
                context,
                facts,
              });
              return {
                totalRecipients: operational.recipients.length,
                marketingRecipients: marketing.recipients.length,
              };
            }),
            Effect.withSpan("CampaignRecipientService.countByPurpose")
          ),
      } satisfies ICampaignRecipientService;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CampaignCandidateRepository.Live,
        AudienceFactsService.Live
      )
    )
  );

  /**
   * Connects to the host's Dotypos for each resolution, so a host without it
   * fails only the resolutions, as an unavailable source.
   */
  static OnDemand = Layer.effect(
    this,
    Effect.gen(function* () {
      const database = Layer.succeed(
        WorkspaceDatabase,
        yield* WorkspaceDatabase
      );
      const dotypos = yield* hostDotypos;
      const recipients = CampaignRecipientService.Default.pipe(
        Layer.provide(AudienceFactsService.Default),
        Layer.provide(
          Layer.merge(CampaignCandidateRepository.Default, dotypos)
        ),
        Layer.provide(database)
      );
      const withRecipients = <A>(
        read: (
          service: ICampaignRecipientService
        ) => Effect.Effect<A, CampaignRecipientResolutionError>
      ) =>
        CampaignRecipientService.use(read).pipe(
          Effect.provide(recipients),
          Effect.mapError((cause) =>
            cause instanceof CampaignRecipientResolutionError
              ? cause
              : CampaignRecipientResolutionError.dotypos(cause)
          )
        );
      return {
        resolve: (input) => withRecipients((service) => service.resolve(input)),
        countByPurpose: (input) =>
          withRecipients((service) => service.countByPurpose(input)),
      } satisfies ICampaignRecipientService;
    })
  ).pipe(Layer.provide(WorkspaceDatabase.Default));
}

const toCandidate = (facts: CampaignCandidateFacts): Candidate => ({
  dotyposCustomerId: facts.dotyposCustomerId,
  hasAccount: facts.hasAccount,
  latestReservationAt: facts.latestReservationAt,
  locale: resolveRecipientLocale(facts),
  hasActiveMarketingConsent: facts.hasActiveMarketingConsent,
});

type Evaluation = {
  readonly filter: AudienceFilter;
  readonly context: AudienceEvaluationContext;
  readonly facts: AudienceFacts;
};

/** Drops candidates the local conditions or language gate already rule out. */
const selectLocalMatches = ({
  candidates,
  filter,
  context,
  facts,
  eligibleLocale,
}: Evaluation & {
  readonly candidates: readonly CampaignCandidateFacts[];
  readonly eligibleLocale?: ((locale: Locale) => boolean) | undefined;
}) =>
  candidates.map(toCandidate).filter(
    (candidate) =>
      (eligibleLocale === undefined || eligibleLocale(candidate.locale)) &&
      evaluateAudienceFilter({
        filter,
        context,
        facts,
        candidate,
        profile: Option.none(),
      }) !== "noMatch"
  );

const classifyRecipients = ({
  localMatches,
  profiles,
  filter,
  context,
  facts,
}: Evaluation & {
  readonly localMatches: readonly Candidate[];
  readonly profiles: ReadonlyMap<DotyposCustomerId, DotyposCustomer>;
}): CampaignRecipientResolution => {
  const classified = localMatches.flatMap((candidate) => {
    const profile = Option.fromNullishOr(
      profiles.get(candidate.dotyposCustomerId)
    );
    return evaluateAudienceFilter({
      filter,
      context,
      facts,
      candidate,
      profile,
    }) === "noMatch"
      ? []
      : [classify(candidate, profile)];
  });
  return {
    ...deduplicate(
      classified.filter(
        (entry): entry is EligibleRecipient => !("reason" in entry)
      )
    ),
    exclusions: classified
      .filter((entry): entry is CampaignRecipientExclusion => "reason" in entry)
      .sort(byCustomerId),
  };
};

const classify = (
  candidate: Candidate,
  profile: Option.Option<DotyposCustomer>
): EligibleRecipient | CampaignRecipientExclusion =>
  Result.match(
    campaignEligibility({
      profile,
      stage: CampaignEligibilityStage.Resolution(),
    }),
    {
      onFailure: (reason) => ({
        dotyposCustomerId: candidate.dotyposCustomerId,
        reason,
      }),
      onSuccess: (email) => ({ ...candidate, email }),
    }
  );

const deduplicate = (eligible: readonly EligibleRecipient[]) => {
  const groups = Map.groupBy(eligible, ({ email }) => campaignMailboxOf(email));
  const recipients: CampaignRecipient[] = [];
  const duplicates: CampaignRecipientDuplicate[] = [];
  for (const [email, group] of groups) {
    const [recipient, ...others] = group.toSorted(byRecipientPreference);
    if (!recipient) continue;
    recipients.push({
      dotyposCustomerId: recipient.dotyposCustomerId,
      locale: recipient.locale,
      email: recipient.email,
    });
    if (others.length > 0) {
      duplicates.push({
        email,
        recipientCustomerId: recipient.dotyposCustomerId,
        duplicateCustomerIds: others
          .map(({ dotyposCustomerId }) => dotyposCustomerId)
          .toSorted(),
      });
    }
  }
  return {
    recipients: recipients.sort(byCustomerId),
    duplicates: duplicates.sort(
      Order.mapInput(
        Order.String,
        ({ email }: CampaignRecipientDuplicate) => email
      )
    ),
  };
};
