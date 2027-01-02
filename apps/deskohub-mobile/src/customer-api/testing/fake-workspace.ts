import { isSupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  CurrentCustomerSession,
  CustomerAccessCodeUnavailable,
  type CustomerAccountApi,
  type CustomerAccountDeletionResult,
  CustomerAccountLinkRequired,
  type CustomerAccountState,
  type CustomerAuthEndpoints,
  CustomerAuthApi as CustomerAuthHttpApi,
  CustomerAvatarRejected,
  type CustomerAvatarRejectionReason,
  type CustomerCompaniesApi,
  type CustomerCompanyDetails,
  CustomerCompanyNotFound,
  CustomerCompanyRegistryUnavailable,
  CustomerDataExportUnavailable,
  CustomerFeatureUnavailable,
  CustomerInvitationResendRefused,
  CustomerInvoiceNotFound,
  CustomerInvoiceNotIssued,
  type CustomerInvoicesApi,
  CustomerMarketingPreferencesRejected,
  type CustomerOrderStatus,
  CustomerPassesUnavailable,
  type CustomerPassList,
  type CustomerPassPurchaseStatus,
  type CustomerPaymentPage,
  CustomerPaymentPageClosed,
  type CustomerPaymentPageClosedReason,
  type CustomerPaymentRetry,
  CustomerPaymentRetryRefused,
  type CustomerPaymentRetryRefusedReason,
  type CustomerProfile,
  type CustomerProfileSave,
  CustomerRateLimited,
  CustomerRequestOriginCheck,
  CustomerRequestRejected,
  CustomerReservationNotFound,
  type CustomerReservationOrderId,
  type CustomerReservationsApi,
  type CustomerSavedCards,
  CustomerSavedPaymentMethodsUnavailable,
  CustomerServiceUnavailable,
  CustomerSessionAuthentication,
  CustomerSessionRequired,
  type CustomerUnlimitedAutoRenewal,
  type CustomerUnlimitedAutoRenewals,
  CustomerWithdrawalNameRequired,
  type CustomerWithdrawalQuote,
  type CustomerWithdrawalReceipt,
  CustomerWithdrawalRefundChanged,
  CustomerWithdrawalRefused,
  type CustomerWithdrawalRefusedReason,
  customerApiClientHeader,
  type ProfileCompletionReferralOutcome,
  profileCompletionSaveOf,
  profileUpdateSaveOf,
  type SaveCustomerAnalyticsPreference,
  type SyncCustomerAnalyticsConsent,
  WorkspaceCustomerApi,
  WorkspaceCustomerApiWithTeamTable,
} from "@deskohub/workspace-customer-api";
import {
  consentBannerRevision,
  customerAnalyticsConsentHeader,
} from "@deskohub/workspace-customer-api/consent-banner";
import { Clock, Effect, Layer, Stream } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
  Multipart,
} from "effect/http";
import {
  HttpApiBuilder,
  type HttpApiEndpoint,
  type HttpApiGroup,
} from "effect/http-api";
import {
  pragueMidnight,
  pragueToday,
} from "../../booking/selection/prague-date";
import {
  fakeBookingGroup,
  fakeTeamTableGroup,
} from "../../booking/testing/fake-booking-api";
import { issueFakePaymentPage } from "../../booking/testing/fake-payment-gateway";
import {
  type FakeWorkspaceData,
  type SampleAccountKind,
  sampleCompanies,
  sampleEstablishment,
  sampleUnreachableCompanyId,
  sampleWorkspaceData,
} from "./sample-fixtures";

/** The origin the fake Workspace serves. */
export const fakeWorkspaceOrigin = "https://workspace.deskohub.example";

/** A failure the fake answers for one endpoint before its handler runs. */
export type FakeRequestOutcome =
  | "session-required"
  | "rate-limited"
  | "service-unavailable"
  /**
   * The server handles the request, then the connection breaks: the client
   * sees a transport failure although a write was applied.
   */
  | "transport-failure"
  /**
   * The server handles the request, then a later step fails: it answers
   * "unavailable" although a write was applied.
   */
  | "unavailable-once-applied"
  /** No answer ever comes; the client's timeout decides. */
  | "hang"
  /** The server handles the request, then answers a body nobody can read. */
  | "unreadable-answer"
  /**
   * Better Auth endpoints only: the session is too old for this change
   * (403 `SESSION_NOT_FRESH`), so the customer must confirm it's them.
   */
  | "session-not-fresh";

type EndpointName =
  | "getAvailability"
  | "getSlots"
  | "getQuote"
  | "getStatus"
  | "addInvitees"
  | HttpApiEndpoint.Identifier<
      | HttpApiGroup.Endpoints<typeof CustomerAccountApi>
      | HttpApiGroup.Endpoints<typeof CustomerReservationsApi>
      | HttpApiGroup.Endpoints<typeof CustomerInvoicesApi>
      | HttpApiGroup.Endpoints<typeof CustomerCompaniesApi>
      | HttpApiGroup.Endpoints<typeof CustomerAuthEndpoints>
    >
  | "listPassOffers"
  | "listPasses"
  | "getPassPurchaseStatus"
  | "resendPassInvitation"
  | "getUnlimitedAutoRenewals"
  | "cancelUnlimitedAutoRenewal";

const requestOutcomes: ReadonlyArray<FakeRequestOutcome> = [
  "session-required",
  "rate-limited",
  "service-unavailable",
  "transport-failure",
  "unavailable-once-applied",
  "hang",
  "unreadable-answer",
  "session-not-fresh",
];

/**
 * The failures sample data answers every request of an endpoint with, so a
 * capture can show a loading or failed state: `endpoint=outcome` pairs,
 * comma separated, such as `listInvoices=hang`. Unknown outcomes are left
 * out.
 */
export const sampleRequestOutcomes = (
  text: string | undefined
): ReadonlyArray<readonly [EndpointName, FakeRequestOutcome]> =>
  (text ?? "").split(",").flatMap((pair) => {
    const [endpoint, outcome] = pair.split("=").map((part) => part.trim());
    return endpoint !== undefined &&
      endpoint !== "" &&
      requestOutcomes.includes(outcome as FakeRequestOutcome)
      ? [[endpoint as EndpointName, outcome as FakeRequestOutcome] as const]
      : [];
  });

/** Whole seconds from one instant to a later one, rounded up. */
export const secondsBetween = (from: Date, to: Date) =>
  Math.ceil((to.getTime() - from.getTime()) / 1000);

/**
 * An in-memory Workspace serving the real customer API and Better Auth
 * contracts, so the app's real clients, transports and error decoding run
 * against it. Tests and the sample-data mode read and change `data`, inject
 * failures per endpoint, and read `calls`.
 */
export class FakeWorkspace {
  data: FakeWorkspaceData;
  signedIn = true;
  /**
   * Whether the Workspace can read the customer's profile. While it can't,
   * the account answers `authenticated-unavailable`, not a failure.
   */
  profileReadable = true;
  /** How many more account reads find the profile readable. */
  profileReadableTimes = Number.POSITIVE_INFINITY;
  /** Whether the Workspace offers Google sign-in; off, as an unconfigured one. */
  googleSignInEnabled = false;
  /**
   * How first-time completion answers a submitted referral code: the outcome
   * it reports (and stores on the linked account), or `"unavailable"`, which
   * refuses the completion and creates nothing.
   */
  referralCodeAnswer: ProfileCompletionReferralOutcome | "unavailable" = {
    status: "applied",
  };
  savedCards: CustomerSavedCards = { enabled: false, cards: [] };
  /**
   * When true, `getSavedCards` enables saved cards only on requests that
   * present `x-deskohub-analytics-consent: String(consentBannerRevision)`.
   */
  savedCardsRequiresConsentHeader = false;
  /**
   * How the next deletion request ends. Only `deleted` deletes the account
   * and ends the session.
   */
  deletionOutcome: CustomerAccountDeletionResult["status"] = "deleted";
  /** Endpoint names in the order requests reached them. */
  readonly calls: EndpointName[] = [];
  /** The analytics consent header seen on each Customer API request, in order. */
  readonly analyticsConsentHeaders: Array<{
    readonly endpoint: EndpointName;
    readonly header: string | undefined;
  }> = [];
  /**
   * The account's current analytics decision, if it made one; `notice` says
   * whether a grant was given under the current privacy notice.
   */
  analyticsDecision: FakeAnalyticsDecision | undefined;
  /** What each analytics consent sync sent, in order. */
  readonly analyticsSyncs: SyncCustomerAnalyticsConsent[] = [];
  /** What each analytics preference save sent, in order. */
  readonly analyticsPreferenceSaves: SaveCustomerAnalyticsPreference[] = [];
  /**
   * Runs while an analytics consent sync or preference save is handled,
   * before it answers, as when the device changes meanwhile.
   */
  onAnalyticsConsentRequest: (() => void) | undefined;
  /**
   * Awaited before an analytics consent sync answers, as a slow response;
   * the answer is the account's decision once it settles.
   */
  analyticsSyncDelay: Promise<void> | undefined;
  /** The companies the company lookup finds, by company ID. */
  companies: ReadonlyMap<string, CustomerCompanyDetails> = sampleCompanies;
  /**
   * What reopening an order's payment page answers: the page, or why it is
   * closed. No sample order has a payment still open on the provider's page.
   */
  paymentPage: CustomerPaymentPage | CustomerPaymentPageClosedReason =
    "no_active_attempt";
  /**
   * What paying an order again answers: its checkout, or why it is refused.
   * Unset, no sample payment ended unpaid: a paid order answers as paid, any
   * other as one whose reservation has ended.
   */
  paymentRetry:
    | CustomerPaymentRetry
    | CustomerPaymentRetryRefusedReason
    | undefined;
  /**
   * What the withdrawal quote answers for every order: the quote, or why the
   * customer can't withdraw. Unset, each order answers for itself
   * (`withdrawalFor`).
   */
  withdrawal:
    | CustomerWithdrawalQuote
    | CustomerWithdrawalRefusedReason
    | undefined;
  /** Awaited before the quote answers, as a slow response. */
  withdrawalQuoteDelay: Promise<void> | undefined;
  /** Awaited before a withdrawal is recorded, as a slow response. */
  withdrawalDelay: Promise<void> | undefined;
  /** Awaited once an uploaded avatar is stored, as a slow answer. */
  avatarAnswerDelay: Promise<void> | undefined;
  passList: CustomerPassList | undefined;
  passPurchaseStatus: CustomerPassPurchaseStatus | undefined;
  /** Synthetic renewal state for app subscription controls. */
  autoRenewals: CustomerUnlimitedAutoRenewals = {
    enrollmentAvailable: false,
    renewalEveryDays: 30,
    renewals: [],
  };
  /** Whether the release withholds passes, and so the renewals too. */
  autoRenewalsWithheld = false;
  /** Whether a simulated ambiguous cancellation reached the server state. */
  autoRenewalCancellationApplied = true;
  private readonly outcomes = new Map<EndpointName, FakeRequestOutcome[]>();

  constructor(data: FakeWorkspaceData = sampleWorkspaceData("linked")) {
    this.data = data;
  }

  static forKind(kind: SampleAccountKind, now?: Date) {
    return new FakeWorkspace(sampleWorkspaceData(kind, now));
  }

  /** How long a `rate-limited` answer says to wait, when it says so. */
  rateLimitedForSeconds: number | undefined;

  /** How far the Workspace's clock is ahead of the device's. */
  clockAheadMillis = 0;

  /** The clock holds run on. */
  holdNow = () => new Date(Date.now() + this.clockAheadMillis);

  /** An order's state as a status read answers it now. */
  orderState<State extends { readonly holdExpiresAt?: string | undefined }>(
    state: State
  ): State {
    if (state.holdExpiresAt === undefined) return state;
    return {
      ...state,
      holdRemainingSeconds: secondsBetween(
        this.holdNow(),
        new Date(state.holdExpiresAt)
      ),
    };
  }

  /** Answers the endpoint's next `times` requests with `outcome`. */
  fail(endpoint: EndpointName, outcome: FakeRequestOutcome, times = 1) {
    const queued = this.outcomes.get(endpoint) ?? [];
    this.outcomes.set(endpoint, [
      ...queued,
      ...Array.from({ length: times }, () => outcome),
    ]);
  }

  /** Moves a sample order to `status`; other data stays. */
  setOrderStatus(
    orderId: CustomerReservationOrderId,
    status: CustomerOrderStatus
  ) {
    const order = this.data.orders.get(orderId);
    if (order === undefined) throw new Error(`no sample order ${orderId}`);
    this.data = {
      ...this.data,
      orders: new Map(this.data.orders).set(orderId, {
        ...order,
        state: { ...order.state, status },
      }),
    };
  }

  /**
   * What the withdrawal quote answers for the order: already withdrawn once
   * recorded, else the set answer, else a full refund of its total while its
   * list entry is withdrawable, and not withdrawable otherwise.
   */
  withdrawalFor(
    orderId: CustomerReservationOrderId
  ): CustomerWithdrawalQuote | CustomerWithdrawalRefusedReason {
    const order = this.data.orders.get(orderId);
    if (order?.state.withdrawal !== undefined) return "already_withdrawn";
    if (this.withdrawal !== undefined) return this.withdrawal;
    const { history } = this.data;
    const entry = [...history.current, ...history.past].find(
      (row) => row.orderId === orderId
    );
    const total = order?.state.total;
    if (entry?.withdrawal?.eligible !== true || total === undefined)
      return "not_withdrawable";
    return {
      contractId: orderId,
      contractLabel: "Sample booking",
      customerName: "Jana Nováková",
      receiptEmail: this.data.account.email,
      paidAmount: total,
      refundAmount: total,
      refundBasis: { kind: "full" },
      refundTermsKey: "sample-refund-terms",
      periodEndsAt: entry.withdrawal.periodEndsAt,
    };
  }

  /**
   * Records a withdrawal from the order as the Workspace does: its status
   * carries the withdrawal, its PIN is gone, and the list shows it cancelled
   * under past, no longer withdrawable.
   */
  recordWithdrawal(
    orderId: CustomerReservationOrderId,
    receipt: CustomerWithdrawalReceipt
  ) {
    const order = this.data.orders.get(orderId);
    const { history } = this.data;
    const entry = [...history.current, ...history.past].find(
      (row) => row.orderId === orderId
    );
    const others = (rows: typeof history.current) =>
      rows.filter((row) => row.orderId !== orderId);
    this.data = {
      ...this.data,
      orders:
        order === undefined
          ? this.data.orders
          : new Map(this.data.orders).set(orderId, {
              ...order,
              access: undefined,
              state: {
                ...order.state,
                withdrawal: {
                  submittedAt: receipt.submittedAt,
                  refundAmount: receipt.refundAmount,
                },
              },
            }),
      history:
        entry === undefined
          ? history
          : {
              ...history,
              current: others(history.current),
              past: [
                { ...entry, status: "cancelled", withdrawal: undefined },
                ...others(history.past),
              ],
            },
    };
  }

  /** Changes the account; other data stays. */
  setAccount(account: CustomerAccountState) {
    this.data = { ...this.data, account };
  }

  /** @internal Takes the next injected outcome for the endpoint. */
  nextOutcome(endpoint: EndpointName): FakeRequestOutcome | undefined {
    const queued = this.outcomes.get(endpoint);
    const next = queued?.shift();
    if (queued?.length === 0) this.outcomes.delete(endpoint);
    return next;
  }

  /** The parts of each avatar upload the Workspace admitted, in order. */
  readonly avatarUploads: Array<ReadonlyArray<FakeAvatarUploadPart>> = [];
  private readonly avatarRejections: CustomerAvatarRejectionReason[] = [];

  /** Refuses the next admitted avatar upload with `reason` (422). */
  rejectNextAvatar(reason: CustomerAvatarRejectionReason) {
    this.avatarRejections.push(reason);
  }

  /** @internal Takes the next queued avatar refusal. */
  nextAvatarRejection(): CustomerAvatarRejectionReason | undefined {
    return this.avatarRejections.shift();
  }
}

/** The account's analytics decision as the fake Workspace keeps it. */
export interface FakeAnalyticsDecision {
  readonly granted: boolean;
  readonly decidedAt: string;
  readonly notice: "current" | "earlier";
}

/**
 * The Workspace's sync rules in brief: a device choice newer than the
 * account's decision becomes it; the answer is the account's withdrawal over
 * an accepting choice it didn't take, or its current-notice grant for a
 * device without a choice.
 */
const syncAnalyticsConsent = (
  workspace: FakeWorkspace,
  { choice }: SyncCustomerAnalyticsConsent
) => {
  const current = workspace.analyticsDecision;
  if (choice === null) {
    return current?.granted && current.notice === "current"
      ? { kind: "grant" as const, decidedAt: current.decidedAt }
      : { kind: "unchanged" as const };
  }
  const mirrored =
    current === undefined ||
    Date.parse(choice.decidedAt) > Date.parse(current.decidedAt);
  if (mirrored) {
    workspace.analyticsDecision = {
      granted: choice.analytics,
      decidedAt: new Date(Date.parse(choice.decidedAt)).toISOString(),
      notice: "current",
    };
    return { kind: "unchanged" as const };
  }
  return choice.analytics && !current.granted
    ? { kind: "withdraw" as const, decidedAt: current.decidedAt }
    : { kind: "unchanged" as const };
};

/** One part of an avatar upload body, as the fake Workspace read it. */
export type FakeAvatarUploadPart =
  | {
      readonly _tag: "File";
      readonly field: string;
      readonly name: string;
      readonly contentType: string;
      readonly bytes: Uint8Array;
    }
  | { readonly _tag: "Field"; readonly field: string; readonly value: string };

// Reads every part of an upload body. A body the multipart parser can't read,
// such as a React Native URI part in the on-device sample-data mode, records
// no parts; other failures surface.
const avatarUploadParts = (
  payload: Stream.Stream<Multipart.Part, Multipart.MultipartError>
) =>
  payload.pipe(
    Stream.mapEffect(
      (part): Effect.Effect<FakeAvatarUploadPart, Multipart.MultipartError> =>
        Multipart.isFile(part)
          ? Effect.map(part.contentEffect, (bytes) => ({
              _tag: "File" as const,
              field: part.key,
              name: part.name,
              contentType: part.contentType,
              bytes,
            }))
          : Effect.succeed({
              _tag: "Field" as const,
              field: part.key,
              value: Multipart.isField(part) ? part.value : "",
            })
    ),
    Stream.runCollect,
    Effect.catchTag("MultipartError", () => Effect.succeed([]))
  );

// The saved language the Workspace's session check reads with the session.
const savedLocaleOf = ({ locale }: CustomerAccountState) =>
  locale !== null && isSupportedLocale(locale) ? locale : null;

// Dotypos stores a cleared phone as blank, which reads back as no phone.
// As the Workspace stores it: billing without a single value is no billing.
const storedBilling = (
  billing: CustomerProfileSave["billing"]
): CustomerProfile["billing"] => {
  if (billing === undefined) return null;
  const business = billing.kind === "business" ? billing : undefined;
  const values = {
    addressLine1: billing.addressLine1 || null,
    addressLine2: billing.addressLine2 || null,
    city: billing.city || null,
    zip: billing.zip || null,
    country: billing.country || null,
    companyName: business?.companyName || null,
    companyId: business?.companyId || null,
    vatId: business?.vatId || null,
  };
  return Object.values(values).every((value) => value === null)
    ? null
    : { kind: billing.kind, ...values };
};

const storedProfile = (input: CustomerProfileSave): CustomerProfile => ({
  firstName: input.firstName,
  lastName: input.lastName || null,
  phone: input.phone || null,
  billing: storedBilling(input.billing),
});

const linkRequiredReason = (
  account: CustomerAccountState
): CustomerAccountLinkRequired["reason"] =>
  account.kind === "deletion-pending" || account.kind === "support-required"
    ? account.kind
    : "profile-missing";

// The account carries the session settings as the Workspace reads them now:
// `passkeys` and `assistants` reflect the standalone lists, present only
// where the account state carries them.
// The signed-in account whose profile the Workspace couldn't read.
const withoutProfile = ({
  email,
  deletion,
  passkeys,
  assistants,
  locale,
}: CustomerAccountState): CustomerAccountState => ({
  kind: "authenticated-unavailable",
  email,
  deletion,
  passkeys,
  assistants,
  locale,
});

const accountView = (data: FakeWorkspaceData): CustomerAccountState => ({
  ...data.account,
  ...(data.account.passkeys === undefined
    ? {}
    : {
        passkeys: {
          ...data.account.passkeys,
          passkeys: [...data.passkeys],
        },
      }),
  ...(data.account.assistants === undefined
    ? {}
    : { assistants: [...data.assistants] }),
});

/** A ZIP archive with no entries: its end-of-central-directory record. */
const emptyZipArchive = Uint8Array.of(
  0x50,
  0x4b,
  0x05,
  0x06,
  ...new Array<number>(18).fill(0)
);

const serverLayer = (workspace: FakeWorkspace) => {
  const linkedAccount = Effect.suspend(() => {
    const { account } = workspace.data;
    return account.kind === "linked"
      ? Effect.succeed(account)
      : Effect.fail(
          new CustomerAccountLinkRequired({
            reason: linkRequiredReason(account),
          })
        );
  });
  const order = (orderId: string) =>
    Effect.suspend(() => {
      const found = workspace.data.orders.get(orderId);
      return found === undefined
        ? Effect.fail(new CustomerReservationNotFound())
        : Effect.succeed(found);
    });
  const update = (change: (data: FakeWorkspaceData) => FakeWorkspaceData) =>
    Effect.sync(() => {
      workspace.data = change(workspace.data);
    });

  const savedCardsUnavailable = () =>
    Effect.fail(new CustomerSavedPaymentMethodsUnavailable());

  const account = HttpApiBuilder.group(
    WorkspaceCustomerApi,
    "account",
    (handlers) =>
      handlers
        .handle("getSavedCards", () =>
          Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
            if (!workspace.savedCardsRequiresConsentHeader) {
              return workspace.savedCards;
            }
            const consented =
              request.headers[customerAnalyticsConsentHeader] ===
              String(consentBannerRevision);
            return consented
              ? workspace.savedCards
              : { enabled: false, cards: [] };
          })
        )
        .handle("startSavedCardEnrollment", () =>
          workspace.savedCards.enabled
            ? Effect.succeed({
                orderId: "dhcard123456789abc",
                hostedPage: issueFakePaymentPage(
                  "dhcard123456789abc",
                  () => undefined
                ),
              })
            : savedCardsUnavailable()
        )
        .handle("verifySavedCardEnrollment", ({ payload }) =>
          Effect.sync(() => {
            if (payload.orderId !== "dhcard123456789abc")
              return { status: "not_found" as const };
            if (payload.cancelled) return { status: "cancelled" as const };
            const card = {
              contractId: "dh123456789abc",
              circuit: "VISA",
              suffix: "1234",
            };
            const { cards } = workspace.savedCards;
            if (!cards.some((item) => item.contractId === card.contractId))
              workspace.savedCards = {
                ...workspace.savedCards,
                cards: [...cards, card],
              };
            return { status: "confirmed" as const };
          })
        )
        .handle("removeSavedCard", ({ payload }) =>
          workspace.savedCards.enabled
            ? Effect.sync(() => {
                workspace.savedCards = {
                  enabled: true,
                  cards: workspace.savedCards.cards.filter(
                    (card) => card.contractId !== payload.contractId
                  ),
                };
                return { status: "removed" as const };
              })
            : savedCardsUnavailable()
        )
        .handle("getAccount", () =>
          Effect.sync(() =>
            workspace.profileReadable && workspace.profileReadableTimes-- > 0
              ? accountView(workspace.data)
              : withoutProfile(workspace.data.account)
          )
        )
        .handle("updateProfile", ({ payload }) =>
          Effect.all([linkedAccount, profileUpdateSaveOf(payload)]).pipe(
            Effect.flatMap(([current, save]) =>
              update((data) => ({
                ...data,
                account: { ...current, profile: storedProfile(save) },
              }))
            ),
            Effect.as({ status: "updated" as const })
          )
        )
        // Any signed-in account saves its language, except while its
        // deletion is pending.
        .handle("updateLocale", ({ payload: { locale } }) =>
          Effect.suspend(() =>
            workspace.data.account.kind === "deletion-pending"
              ? Effect.fail(
                  new CustomerAccountLinkRequired({
                    reason: "deletion-pending",
                  })
                )
              : update((data) => ({
                  ...data,
                  account: { ...data.account, locale },
                }))
          ).pipe(Effect.as({ locale }))
        )
        .handle("completeProfile", ({ payload }) =>
          Effect.flatMap(profileCompletionSaveOf(payload), (save) =>
            Effect.suspend(
              (): Effect.Effect<
                | {
                    readonly status: "completed";
                    readonly referral?: ProfileCompletionReferralOutcome;
                  }
                | { readonly status: "referral-code-unavailable" },
                CustomerAccountLinkRequired
              > => {
                const current = workspace.data.account;
                // A linked account just saves: its referral code no longer
                // counts.
                if (current.kind === "linked")
                  return update((data) => ({
                    ...data,
                    account: { ...current, profile: storedProfile(save) },
                  })).pipe(Effect.as({ status: "completed" as const }));
                if (current.kind !== "completion-required") {
                  return Effect.fail(
                    new CustomerAccountLinkRequired({
                      reason: linkRequiredReason(current),
                    })
                  );
                }
                const answer = workspace.referralCodeAnswer;
                if (save.referralCode !== undefined && answer === "unavailable")
                  return Effect.succeed({
                    status: "referral-code-unavailable" as const,
                  });
                const referral =
                  save.referralCode === undefined || answer === "unavailable"
                    ? undefined
                    : answer;
                return update((data) => ({
                  ...data,
                  account: {
                    kind: "linked",
                    email: current.email,
                    deletion: current.deletion,
                    passkeys: current.passkeys,
                    assistants: current.assistants,
                    locale: current.locale,
                    profile: storedProfile(save),
                    avatar: { kind: "available", avatar: null },
                    referralsEnabled: current.referralsEnabled,
                    referrals: data.referrals,
                    ...(referral && { signupReferral: referral }),
                  },
                })).pipe(
                  Effect.as({
                    status: "completed" as const,
                    ...(referral && { referral }),
                  })
                );
              }
            )
          )
        )
        .handle("uploadAvatar", ({ payload }) =>
          Effect.Do.pipe(
            // Admitted only while avatars are released for a linked account.
            Effect.bind("current", () =>
              Effect.filterOrFail(
                linkedAccount,
                (account) => account.avatar.kind !== "hidden",
                () => new CustomerFeatureUnavailable({ feature: "avatars" })
              )
            ),
            Effect.bind("parts", () => avatarUploadParts(payload)),
            Effect.tap(({ parts }) =>
              Effect.sync(() => workspace.avatarUploads.push(parts))
            ),
            Effect.tap(() =>
              Effect.suspend(() => {
                const reason = workspace.nextAvatarRejection();
                return reason === undefined
                  ? Effect.void
                  : Effect.fail(new CustomerAvatarRejected({ reason }));
              })
            ),
            Effect.flatMap(({ current }) => {
              const avatar = {
                url: `${fakeWorkspaceOrigin}/avatars/sample.png`,
                version: Date.now(),
              };
              return update((data) => ({
                ...data,
                account: { ...current, avatar: { kind: "available", avatar } },
              })).pipe(
                Effect.andThen(
                  Effect.promise(
                    () => workspace.avatarAnswerDelay ?? Promise.resolve()
                  )
                ),
                Effect.as(avatar)
              );
            })
          )
        )
        .handle("removeAvatar", () =>
          Effect.filterOrFail(
            linkedAccount,
            (account) => account.avatar.kind !== "hidden",
            () => new CustomerFeatureUnavailable({ feature: "avatars" })
          ).pipe(
            Effect.flatMap((current) =>
              update((data) => ({
                ...data,
                account: {
                  ...current,
                  avatar: { kind: "available", avatar: null },
                },
              }))
            )
          )
        )
        .handle("listPasskeys", () =>
          Effect.suspend(() =>
            workspace.data.account.passkeys === undefined
              ? Effect.fail(
                  new CustomerFeatureUnavailable({ feature: "passkeys" })
                )
              : Effect.succeed(workspace.data.passkeys)
          )
        )
        .handle("listAssistantConnections", () =>
          Effect.sync(() => workspace.data.assistants)
        )
        .handle("getMarketingPreferences", () =>
          Effect.flatMap(linkedAccount, () =>
            Effect.sync(() => workspace.data.marketing)
          )
        )
        .handle("saveMarketingPreferences", ({ payload }) =>
          Effect.flatMap(linkedAccount, () =>
            payload.context === workspace.data.marketing.context
              ? update((data) => ({
                  ...data,
                  marketing: {
                    status: payload.granted ? "active" : "withdrawn",
                    context: `${data.marketing.context}+`,
                  },
                }))
              : Effect.fail(
                  new CustomerMarketingPreferencesRejected({
                    reason: "stale-context",
                  })
                )
          )
        )
        .handle("syncAnalyticsConsent", ({ payload }) =>
          Effect.sync(() => {
            workspace.analyticsSyncs.push(payload);
            workspace.onAnalyticsConsentRequest?.();
          }).pipe(
            Effect.andThen(
              Effect.promise(
                () => workspace.analyticsSyncDelay ?? Promise.resolve()
              )
            ),
            Effect.map(() => syncAnalyticsConsent(workspace, payload))
          )
        )
        .handle("getAnalyticsPreference", () =>
          Effect.sync(() => ({
            granted: workspace.analyticsDecision?.granted ?? false,
          }))
        )
        // The decision is made now, answered to the millisecond.
        .handle("saveAnalyticsPreference", ({ payload }) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const { granted } = payload;
            workspace.analyticsPreferenceSaves.push(payload);
            workspace.onAnalyticsConsentRequest?.();
            const decidedAt = new Date(now).toISOString();
            workspace.analyticsDecision = {
              granted,
              decidedAt,
              notice: "current",
            };
            return { granted, decidedAt };
          })
        )
        .handle("getReferrals", () =>
          Effect.flatMap(linkedAccount, (current) =>
            current.referralsEnabled
              ? Effect.succeed(workspace.data.referrals)
              : Effect.fail(
                  new CustomerFeatureUnavailable({ feature: "referrals" })
                )
          )
        )
        .handle("acknowledgeSignupReferral", () =>
          Effect.flatMap(linkedAccount, ({ signupReferral: _, ...current }) =>
            update((data) => ({ ...data, account: current }))
          )
        )
        // The server serves the archive to the sessions whose account is
        // linked; this one is an empty ZIP.
        .handle("getDataExport", () =>
          Effect.suspend(() =>
            workspace.data.account.kind === "linked"
              ? Effect.succeed(emptyZipArchive)
              : Effect.fail(new CustomerDataExportUnavailable())
          )
        )
        .handle("requestDeletion", () =>
          Effect.sync(() => {
            const status = workspace.deletionOutcome;
            if (status === "deleted") workspace.signedIn = false;
            return { status };
          })
        )
  );

  const reservations = HttpApiBuilder.group(
    WorkspaceCustomerApi,
    "reservations",
    (handlers) =>
      handlers
        .handle("listReservations", () =>
          Effect.suspend(() => {
            const current = workspace.data.account;
            return current.kind === "linked" ||
              current.kind === "review-account"
              ? Effect.succeed(workspace.data.history)
              : Effect.fail(
                  new CustomerAccountLinkRequired({
                    reason: linkRequiredReason(current),
                  })
                );
          })
        )
        .handle("getEstablishment", () => Effect.succeed(sampleEstablishment))
        .handle("listInvitedReservations", () =>
          Effect.sync(() => workspace.data.invited ?? { current: [], past: [] })
        )
        // Sends again to a listed invitee, then accepts no other resend for
        // five minutes, as the Workspace's cooldown does.
        .handle("resendInvitation", ({ params }) =>
          Effect.gen(function* () {
            const found = yield* order(params.orderId);
            const listed = found.state.people?.invitees.some(
              ({ id }) => id === params.inviteeId
            );
            if (listed !== true) {
              return yield* new CustomerReservationNotFound();
            }
            if (found.state.people?.resendable !== true) {
              return yield* new CustomerInvitationResendRefused({
                reason: "not-confirmed",
              });
            }
            const now = Date.now();
            const sent = {
              invitationSentAt: new Date(now).toISOString(),
              resendAvailableAt: new Date(now + 5 * 60_000).toISOString(),
            };
            const people = {
              ...found.state.people,
              invitees: found.state.people.invitees.map((invitee) =>
                invitee.id === params.inviteeId
                  ? { ...invitee, ...sent }
                  : invitee
              ),
            };
            yield* update((data) => ({
              ...data,
              orders: new Map(data.orders).set(params.orderId, {
                ...found,
                state: { ...found.state, people },
                ...(found.teamTable !== undefined && {
                  teamTable: { ...found.teamTable, people },
                }),
              }),
            }));
            return sent;
          })
        )
        .handle("getReservationStatus", ({ params }) =>
          Effect.flatMap(order(params.orderId), (found) =>
            found.teamTable === undefined
              ? Effect.succeed(workspace.orderState(found.state))
              : Effect.fail(new CustomerReservationNotFound())
          )
        )
        .handle("getReservationAccess", ({ params }) =>
          Effect.flatMap(order(params.orderId), ({ access }) => {
            if (access === undefined)
              return Effect.fail(new CustomerAccessCodeUnavailable({}));
            const shownFrom = pragueMidnight(
              pragueToday(new Date(access.accessStartsAt))
            );
            return Effect.flatMap(Clock.currentTimeMillis, (now) =>
              now < shownFrom.getTime()
                ? Effect.fail(
                    new CustomerAccessCodeUnavailable({
                      shownFrom: shownFrom.toISOString(),
                    })
                  )
                : Effect.succeed(access)
            );
          })
        )
        .handle("getReservationInvoice", ({ params }) =>
          Effect.flatMap(order(params.orderId), (found) =>
            found.invoice === undefined
              ? Effect.fail(new CustomerInvoiceNotIssued())
              : Effect.succeed(found.invoice)
          )
        )
        .handle("getPostOrderInvoiceLink", ({ params: { orderId } }) =>
          Effect.map(order(orderId), () => ({
            path: `/en-US/reservation/invoice/${encodeURIComponent(orderId)}?accessToken=synthetic-invoice-access`,
            locale: "en-US" as const,
          }))
        )
        .handle("reopenPaymentPage", ({ params }) =>
          Effect.andThen(
            order(params.orderId),
            Effect.suspend(() => {
              const answer = workspace.paymentPage;
              return typeof answer === "string"
                ? Effect.fail(new CustomerPaymentPageClosed({ reason: answer }))
                : Effect.succeed(answer);
            })
          )
        )
        .handle("getWithdrawalQuote", ({ params }) =>
          Effect.andThen(
            Effect.andThen(
              linkedAccount,
              Effect.promise(
                () => workspace.withdrawalQuoteDelay ?? Promise.resolve()
              )
            ),
            Effect.suspend(() => {
              const answer = workspace.withdrawalFor(params.orderId);
              return typeof answer === "string"
                ? Effect.fail(new CustomerWithdrawalRefused({ reason: answer }))
                : Effect.succeed(answer);
            })
          )
        )
        .handle("withdrawFromReservation", ({ params, payload }) =>
          Effect.andThen(
            Effect.andThen(
              linkedAccount,
              Effect.promise(
                () => workspace.withdrawalDelay ?? Promise.resolve()
              )
            ),
            Effect.suspend(
              (): Effect.Effect<
                CustomerWithdrawalReceipt,
                | CustomerWithdrawalRefused
                | CustomerWithdrawalRefundChanged
                | CustomerWithdrawalNameRequired
              > => {
                const answer = workspace.withdrawalFor(params.orderId);
                if (typeof answer === "string")
                  return Effect.fail(
                    new CustomerWithdrawalRefused({ reason: answer })
                  );
                const {
                  paidAmount,
                  refundAmount,
                  refundBasis,
                  refundTermsKey,
                  periodEndsAt,
                } = answer;
                if (payload.refundTermsKey !== refundTermsKey)
                  return Effect.fail(
                    payload.refundTermsKey === undefined
                      ? new CustomerWithdrawalRefused({
                          reason: "not_withdrawable",
                        })
                      : new CustomerWithdrawalRefundChanged({
                          quote: {
                            paidAmount,
                            refundAmount,
                            refundBasis,
                            refundTermsKey,
                            periodEndsAt,
                          },
                        })
                  );
                // The statement needs a name: the profile's, else the typed one.
                if (
                  answer.customerName === null &&
                  (payload.customerName ?? "").trim() === ""
                )
                  return Effect.fail(new CustomerWithdrawalNameRequired());
                const receipt: CustomerWithdrawalReceipt = {
                  withdrawalId: "sample-withdrawal-1",
                  submittedAt: new Date().toISOString(),
                  refundAmount: answer.refundAmount,
                  receiptEmail: answer.receiptEmail,
                };
                workspace.recordWithdrawal(params.orderId, receipt);
                return Effect.succeed(receipt);
              }
            )
          )
        )
        .handle("retryPayment", ({ params }) =>
          Effect.flatMap(order(params.orderId), (found) => {
            const answer =
              workspace.paymentRetry ??
              (found.state.paymentStatus === "paid"
                ? "paid"
                : "reservation_ended");
            return typeof answer === "string"
              ? Effect.fail(new CustomerPaymentRetryRefused({ reason: answer }))
              : Effect.succeed(answer);
          })
        )
  );

  // The account's invoices; one without a stored PDF or credit note, or any
  // other ID, is not found, as the Workspace answers another customer's
  // invoice and an invoice that isn't cancelled.
  const invoices = HttpApiBuilder.group(
    WorkspaceCustomerApi,
    "invoices",
    (handlers) =>
      handlers
        .handle("listInvoices", () =>
          Effect.andThen(
            linkedAccount,
            Effect.sync(() => ({
              invoices: workspace.data.invoices.map(({ invoice }) => invoice),
            }))
          )
        )
        .handle("getInvoicePdf", ({ params }) =>
          Effect.andThen(
            linkedAccount,
            Effect.suspend(() => {
              const pdf = workspace.data.invoices.find(
                ({ invoice }) => invoice.id === params.invoiceId
              )?.pdf;
              return pdf === undefined
                ? Effect.fail(new CustomerInvoiceNotFound())
                : Effect.succeed(pdf);
            })
          )
        )
        .handle("getCorrectiveDocumentPdf", ({ params }) =>
          Effect.andThen(
            linkedAccount,
            Effect.suspend(() => {
              const pdf = workspace.data.invoices.find(
                ({ invoice }) => invoice.id === params.invoiceId
              )?.creditNotePdf;
              return pdf === undefined
                ? Effect.fail(new CustomerInvoiceNotFound())
                : Effect.succeed(pdf);
            })
          )
        )
        .handle("getPartialCreditPdf", ({ params }) =>
          Effect.andThen(
            linkedAccount,
            Effect.suspend(() => {
              const pdf = workspace.data.invoices.find(
                ({ invoice }) => invoice.id === params.invoiceId
              )?.partialCreditPdfs?.[params.creditNoteId];
              return pdf === undefined
                ? Effect.fail(new CustomerInvoiceNotFound())
                : Effect.succeed(pdf);
            })
          )
        )
  );

  // Any ID the sample companies lack is not found, but for the one the
  // registry never answers for; an account awaiting deletion is refused, as
  // the Workspace refuses it.
  const companies = HttpApiBuilder.group(
    WorkspaceCustomerApi,
    "companies",
    (handlers) =>
      handlers.handle("lookupCompany", ({ params }) =>
        Effect.suspend(
          (): Effect.Effect<
            CustomerCompanyDetails,
            | CustomerAccountLinkRequired
            | CustomerCompanyNotFound
            | CustomerCompanyRegistryUnavailable
          > => {
            if (workspace.data.account.kind === "deletion-pending") {
              return Effect.fail(
                new CustomerAccountLinkRequired({ reason: "deletion-pending" })
              );
            }
            const companyId = params.companyId.trim();
            if (companyId === sampleUnreachableCompanyId) {
              return Effect.fail(new CustomerCompanyRegistryUnavailable());
            }
            const company = workspace.companies.get(companyId);
            return company === undefined
              ? Effect.fail(new CustomerCompanyNotFound())
              : Effect.succeed(company);
          }
        )
      )
  );

  const booking = fakeBookingGroup(workspace);
  const teamTable = fakeTeamTableGroup(workspace);

  const passesUnavailable = () => Effect.fail(new CustomerPassesUnavailable());
  const passes = HttpApiBuilder.group(
    WorkspaceCustomerApi,
    "passes",
    (handlers) =>
      handlers
        .handle("listPassOffers", passesUnavailable)
        .handle("listPasses", () =>
          workspace.passList
            ? Effect.succeed(workspace.passList)
            : passesUnavailable()
        )
        .handle("getPassBookingOptions", passesUnavailable)
        .handle("getUnlimitedAccess", passesUnavailable)
        .handle("getReservationPassFunding", passesUnavailable)
        // Queues a gift's invitation, which then can't be sent again for now.
        .handle("resendPassInvitation", ({ params }) =>
          Effect.suspend(
            (): Effect.Effect<
              { readonly status: "queued" | "unavailable" },
              CustomerPassesUnavailable
            > => {
              const list = workspace.passList;
              if (list === undefined) return passesUnavailable();
              const gift = list.boughtForOthers.find(
                ({ passId }) => passId === params.passId
              );
              if (gift?.canResend !== true)
                return Effect.succeed({ status: "unavailable" });
              workspace.passList = {
                ...list,
                boughtForOthers: list.boughtForOthers.map((entry) =>
                  entry === gift
                    ? { ...gift, invitation: "pending", canResend: false }
                    : entry
                ),
              };
              return Effect.succeed({ status: "queued" });
            }
          )
        )
        .handle("getUnlimitedAutoRenewals", () =>
          workspace.autoRenewalsWithheld
            ? Effect.fail(new CustomerPassesUnavailable())
            : Effect.succeed(workspace.autoRenewals)
        )
        .handle("cancelUnlimitedAutoRenewal", ({ params }) =>
          Effect.sync(() => {
            const renewal = workspace.autoRenewals.renewals.find(
              ({ orderId }) => orderId === params.orderId
            );
            if (renewal === undefined || renewal.status !== "pending")
              return { status: "unavailable" as const };
            if (!workspace.autoRenewalCancellationApplied)
              return { status: "unavailable" as const };
            const cancelled: CustomerUnlimitedAutoRenewal = {
              orderId: renewal.orderId,
              status: "cancelled",
              reason: "customer",
              termsPath: renewal.termsPath,
            };
            workspace.autoRenewals = {
              ...workspace.autoRenewals,
              renewals: workspace.autoRenewals.renewals.map((entry) =>
                entry.orderId === renewal.orderId ? cancelled : entry
              ),
            };
            return { status: "cancelled" as const };
          })
        )
        .handle("getUnlimitedStartDates", passesUnavailable)
        .handle("beginPassPurchase", passesUnavailable)
        .handle("getPassPurchaseStatus", ({ params }) =>
          workspace.passPurchaseStatus?.orderId === params.orderId
            ? Effect.succeed(workspace.passPurchaseStatus)
            : passesUnavailable()
        )
        .handle("submitPassPurchase", passesUnavailable)
        .handle("updatePassPurchasePrice", passesUnavailable)
  );

  const auth = HttpApiBuilder.group(CustomerAuthHttpApi, "auth", (handlers) =>
    handlers
      .handle("getSession", () =>
        Effect.sync(() =>
          workspace.signedIn
            ? {
                session: {
                  id: "sample-session-1",
                  userId: workspace.data.accountId,
                  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                },
                user: {
                  id: workspace.data.accountId,
                  email: workspace.data.account.email,
                  emailVerified: true,
                  name: "",
                  locale: workspace.data.account.locale,
                },
              }
            : null
        )
      )
      .handle("googleSignInStatus", () =>
        Effect.sync(() => ({ enabled: workspace.googleSignInEnabled }))
      )
      .handle("signOut", () =>
        Effect.sync(() => {
          workspace.signedIn = false;
          return { success: true };
        })
      )
      .handle("updatePasskey", ({ payload }) =>
        Effect.suspend(
          (): BetterAuthAnswer<{
            readonly passkey: {
              readonly id: string;
              readonly name: string;
              readonly createdAt: string;
            };
          }> => {
            const passkey = workspace.data.passkeys.find(
              (candidate) => candidate.id === payload.id
            );
            if (passkey === undefined)
              return betterAuthNotFound({ code: "PASSKEY_NOT_FOUND" });
            return update((data) => ({
              ...data,
              passkeys: data.passkeys.map((candidate) =>
                candidate.id === payload.id
                  ? { ...candidate, name: payload.name }
                  : candidate
              ),
            })).pipe(
              Effect.as({
                passkey: {
                  id: passkey.id,
                  name: payload.name,
                  createdAt: passkey.createdAt,
                },
              })
            );
          }
        )
      )
      .handle("deletePasskey", ({ payload }) =>
        Effect.suspend((): BetterAuthAnswer<{ readonly status: boolean }> => {
          if (
            !workspace.data.passkeys.some(
              (candidate) => candidate.id === payload.id
            )
          ) {
            return betterAuthNotFound({ code: "PASSKEY_NOT_FOUND" });
          }
          return update((data) => ({
            ...data,
            passkeys: data.passkeys.filter(
              (candidate) => candidate.id !== payload.id
            ),
          })).pipe(Effect.as({ status: true }));
        })
      )
      .handle("deleteConsent", ({ payload }) =>
        Effect.suspend((): BetterAuthAnswer<void> => {
          if (
            !workspace.data.assistants.some(
              (candidate) => candidate.id === payload.id
            )
          ) {
            return betterAuthNotFound({
              error: "not_found",
              error_description: "no consent",
            });
          }
          return update((data) => ({
            ...data,
            assistants: data.assistants.filter(
              (candidate) => candidate.id !== payload.id
            ),
          }));
        })
      )
  );

  const customerMiddleware = Layer.mergeAll(
    Layer.succeed(CustomerRequestOriginCheck, (httpEffect) =>
      HttpServerRequest.HttpServerRequest.pipe(
        Effect.filterOrFail(
          (request) =>
            request.headers[customerApiClientHeader.name] ===
              customerApiClientHeader.value &&
            request.headers.origin === undefined,
          () => new CustomerRequestRejected({})
        ),
        Effect.andThen(httpEffect)
      )
    ),
    // Injected outcomes are answered as the Workspace's own middleware would.
    Layer.succeed(CustomerSessionAuthentication, (httpEffect, { endpoint }) =>
      Effect.gen(function* () {
        const name = endpoint.identifier as EndpointName;
        const request = yield* HttpServerRequest.HttpServerRequest;
        workspace.calls.push(name);
        workspace.analyticsConsentHeaders.push({
          endpoint: name,
          header: request.headers[customerAnalyticsConsentHeader],
        });
        const outcome = workspace.nextOutcome(name);
        if (outcome === "session-required" || !workspace.signedIn) {
          return yield* new CustomerSessionRequired();
        }
        if (outcome === "rate-limited") {
          const { rateLimitedForSeconds: seconds, clockAheadMillis } =
            workspace;
          return yield* new CustomerRateLimited(
            seconds === undefined
              ? {}
              : {
                  retryAt: new Date(
                    Date.now() + clockAheadMillis + seconds * 1000
                  ).toISOString(),
                  retryAfterSeconds: seconds,
                }
          );
        }
        if (outcome === "service-unavailable") {
          return yield* new CustomerServiceUnavailable();
        }
        if (outcome === "hang") return yield* Effect.never;
        const response = yield* Effect.provideService(
          httpEffect,
          CurrentCustomerSession,
          {
            accountId: workspace.data.accountId,
            email: workspace.data.account.email,
            locale: savedLocaleOf(workspace.data.account),
          }
        );
        if (outcome === "transport-failure") return brokenConnection();
        if (outcome === "unavailable-once-applied") {
          return yield* new CustomerServiceUnavailable();
        }
        if (outcome === "unreadable-answer") {
          return HttpServerResponse.text("<html>gateway</html>", {
            status: 200,
            contentType: "application/json",
          });
        }
        return response;
      })
    )
  );

  return Layer.mergeAll(
    HttpApiBuilder.layer(WorkspaceCustomerApiWithTeamTable).pipe(
      Layer.provide(
        Layer.mergeAll(
          account,
          reservations,
          invoices,
          companies,
          booking,
          passes,
          teamTable
        )
      ),
      Layer.provide(customerMiddleware)
    ),
    HttpApiBuilder.layer(CustomerAuthHttpApi).pipe(Layer.provide(auth))
  ).pipe(Layer.provide(HttpServer.layerServices));
};

// Better Auth refuses a missing resource with 404 and its own body, such as
// `{ code: "PASSKEY_NOT_FOUND" }`. Failing with `CustomerAuthRejected` would
// not do: every reason shares that class, so the server encodes it with the
// first schema, as 400 invalid-request.
const betterAuthNotFound = (body: Readonly<Record<string, string>>) =>
  Effect.succeed(HttpServerResponse.jsonUnsafe(body, { status: 404 }));

/** A handler's answer, or a response it gives as Better Auth would. */
type BetterAuthAnswer<A> = Effect.Effect<
  A | HttpServerResponse.HttpServerResponse
>;

// The server marks a response whose connection the client must see break.
const brokenConnectionHeader = "x-fake-workspace-broken-connection";
const brokenConnection = () =>
  HttpServerResponse.empty({
    status: 500,
    headers: { [brokenConnectionHeader]: "1" },
  });

// Better Auth endpoints have no customer middleware, so the client records
// them and answers their injected outcomes and signed-out mutations as Better
// Auth does.
const endpointOfAuthPath: Record<string, EndpointName> = {
  "/api/auth/get-session": "getSession",
  "/api/auth/sign-out": "signOut",
  "/api/auth/passkey/update-passkey": "updatePasskey",
  "/api/auth/passkey/delete-passkey": "deletePasskey",
  "/api/auth/oauth2/delete-consent": "deleteConsent",
};

const betterAuthRefusal = (
  outcome: FakeRequestOutcome | undefined,
  signedIn: boolean
): Response | undefined => {
  const json = (status: number, body: object) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  if (outcome === "session-required" || !signedIn) {
    return json(401, { code: "UNAUTHORIZED" });
  }
  if (outcome === "rate-limited") return json(429, {});
  if (outcome === "service-unavailable") return json(503, {});
  if (outcome === "session-not-fresh") {
    return json(403, { code: "SESSION_NOT_FRESH" });
  }
  return undefined;
};

/** An `HttpClient` that sends requests to the fake Workspace in memory. */
export const fakeWorkspaceHttpClient = (
  workspace: FakeWorkspace
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(serverLayer(workspace), {
            disableLogger: true,
          })
        ),
        (handler) => Effect.promise(() => handler.dispose())
      );
      return HttpClient.make((request, url) =>
        Effect.gen(function* () {
          const authEndpoint = endpointOfAuthPath[url.pathname];
          const authOutcome =
            authEndpoint === undefined
              ? undefined
              : workspace.nextOutcome(authEndpoint);
          if (authEndpoint !== undefined) workspace.calls.push(authEndpoint);
          if (authOutcome === "hang") return yield* Effect.never;
          const refusal =
            authEndpoint === undefined
              ? undefined
              : betterAuthRefusal(
                  authOutcome,
                  workspace.signedIn || authEndpoint === "getSession"
                );
          if (refusal !== undefined) {
            return HttpClientResponse.fromWeb(request, refusal);
          }
          const webRequest = yield* Effect.orDie(
            HttpClientRequest.toWeb(request)
          );
          const response = yield* Effect.promise(() =>
            server.handler(webRequest)
          );
          if (
            authOutcome === "transport-failure" ||
            response.headers.has(brokenConnectionHeader)
          ) {
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request }),
            });
          }
          return HttpClientResponse.fromWeb(request, response);
        })
      );
    })
  );
