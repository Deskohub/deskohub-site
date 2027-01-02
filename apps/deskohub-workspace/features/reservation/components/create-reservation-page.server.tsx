import "server-only";

import type {
  AdvertisedPriceRequest,
  PreloadedAdvertisedPrice,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import type { PublicPriceListOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { findAdvertisedPriceRequestIndex } from "@deskohub/workspace-domain/features/reservation/advertised-option-prices";
import {
  type CheckoutPeopleSelection,
  checkoutContactQueryParam,
  type ReservationCheckoutContact,
} from "@deskohub/workspace-domain/features/reservation/reservation-checkout-contact";
import { getReservationCustomerQueryMode } from "@deskohub/workspace-domain/features/reservation/reservation-checkout-query";
import {
  type CustomerLastReservationForKind,
  getCheckoutAccountLastReservation,
  getReservationCheckoutCustomerForm,
  type ReservationCheckoutAccount,
  type ReservationCheckoutCustomerForm,
  type ReservationCheckoutFormValues,
} from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import type { ReservationOrderData } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { Effect, Option } from "effect";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { AgentBookingBanner } from "@/features/ai-assistants/components/agent-booking-banner";
import { AgentBookingWhenEnabled } from "@/features/ai-assistants/components/agent-booking-when-enabled";
import { payStateTokenQueryParam } from "@/features/checkout/backend/checkout";
import { restorePayState } from "@/features/checkout/backend/checkout/checkout-pay-state-transport.server";
import type { SignedPayState } from "@/features/checkout/backend/checkout/pay-state";
import {
  checkoutPeopleSelectionForVisitorServices,
  findCheckoutPeopleSelectionForVisitor,
} from "@/features/checkout/backend/checkout/pay-state-checkout-view";
import type { CheckoutSessionId } from "@/features/checkout/checkout-identifiers";
import { PublicOfferingsStructuredData } from "@/features/checkout/components/public-offerings-structured-data";
import {
  type CanonicalPromotionCode,
  discountCodeQueryParam,
  normalizeSubmittedPromotionCode,
} from "@/features/discounts";
import type { Locale } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import type { OrderId } from "@/features/order";
import {
  publicPageMetadata,
  requirePublishedPublicPage,
} from "@/features/public-pages/backend/public-page-route.server";
import type { PublicPageBreadcrumb } from "@/features/public-pages/components/public-page-breadcrumbs";
import { publicPageDefinitions } from "@/features/public-pages/public-page-definitions";
import type { PublicPagePathname } from "@/features/public-pages/public-pages";
import {
  checkoutContactReturnState,
  loadCheckoutPeopleSelection,
} from "@/features/reservation/backend/checkout-contact-return-state";
import { loadReservationCheckoutAccount } from "@/features/reservation/backend/reservation-existing-customer.server";
import { ReservationPagePreloads } from "@/features/reservation/backend/reservation-page-preloads.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import {
  getReservationCheckoutStep,
  reservationCheckoutStepQueryParam,
} from "@/features/reservation/reservation-checkout-step";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import type {
  PreloadedWorkspaceAvailability,
  WorkspaceAvailabilityQuery,
} from "@/features/reservation/workspace-availability";
import { classifyAgentTraffic } from "@/shared/agent-traffic/agent-traffic";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { getSearchParam, type SearchParamsRecord } from "@/shared/utils";
import { toURLSearchParams } from "@/shared/utils/search-params";
import { ReservationPage, ReservationPageTitle } from "./reservation-page";

type ReservationKind = ReservationOrderData["kind"];

type ReservationForKind<Kind extends ReservationKind> = Extract<
  ReservationOrderData,
  { readonly kind: Kind }
>;

const isReservationForKind = <Kind extends ReservationKind>(
  reservation: ReservationOrderData,
  kind: Kind
): reservation is ReservationForKind<Kind> => reservation.kind === kind;

type PayStateForKind<Kind extends ReservationKind> = Extract<
  SignedPayState,
  { readonly reservation: { readonly kind: Kind } }
>;

const isPayStateForKind = <Kind extends ReservationKind>(
  payState: SignedPayState,
  kind: Kind
): payState is PayStateForKind<Kind> => payState.reservation.kind === kind;

/** What a page's family decides from, after the request loads. */
type ReservationPageRequest<Kind extends ReservationKind, PageData> = {
  /** Who reaches the contact-details step. */
  readonly checkoutAccount: ReservationCheckoutAccount<Kind>;
  /** Contact details typed before an email verification that led here. */
  readonly checkoutContact?: ReservationCheckoutContact;
  readonly checkoutPeopleSelection?: CheckoutPeopleSelection;
  readonly locale: Locale;
  /** Page data after the optional form-specific load. */
  readonly pageData: PageData;
  /** The signed reservation a Pay return or edit link reopens. */
  readonly restoredReservation?: RestoredReservation<Kind>;
  readonly searchParams: SearchParamsRecord;
  readonly submittedCode?: CanonicalPromotionCode;
};

type RestoredReservation<Kind extends ReservationKind> = {
  readonly entryPack?: {
    readonly passId: OrderId;
    readonly reservationId: WorkspaceReservationId;
  };
  readonly checkoutSessionId?: CheckoutSessionId;
  readonly officeSelection?: CheckoutPeopleSelection;
  readonly payState: PayStateForKind<Kind>;
  readonly reservation: ReservationForKind<Kind>;
  readonly replacementToken: string;
  readonly submittedCode?: CanonicalPromotionCode;
};

/** The page inputs every family step can read. */
type ReservationPageScope<PageData> = {
  readonly locale: Locale;
  readonly pageData: PageData;
  readonly submittedCode?: CanonicalPromotionCode;
  /** The Prague workspace date the server renders on. */
  readonly today: string;
};

/**
 * The page inputs the structured data is priced from. It is public, so it
 * never sees the submitted code.
 */
type PublicReservationPageScope<PageData> = Omit<
  ReservationPageScope<PageData>,
  "submittedCode"
>;

/** What a signed reservation reopens on its family's page. */
export type ReservationPageRestoration<Values> =
  /** The signed selection, with any selection the URL names beside it. */
  | { readonly kind: "restored"; readonly values: Values }
  /**
   * The signed reservation can't reopen the form, as once its interval has
   * ended. The page opens as a link without a selection would, keeping the
   * checkout it continues.
   */
  | { readonly kind: "ended" }
  /** The signed offer no longer exists; the page shows `content` instead. */
  | { readonly kind: "replaced"; readonly content: ReactNode };

/** The data a family's form opens with. */
export type ReservationPageForm<PageData, Values, HeldPrice = undefined> = {
  readonly checkoutCustomer: ReservationCheckoutCustomerForm;
  readonly checkoutPeopleSelection?: CheckoutPeopleSelection;
  readonly checkoutSessionId?: CheckoutSessionId;
  /** The price a reopened hold keeps, as its family's `holdPrice` gives it. */
  readonly heldPrice?: HeldPrice;
  readonly initialAdvertisedPrices: ReadonlyArray<PreloadedAdvertisedPrice>;
  readonly initialAvailability: ReadonlyArray<PreloadedWorkspaceAvailability>;
  readonly initialValues: Values;
  readonly locale: Locale;
  readonly pageData: PageData;
  readonly replacementToken?: string;
  readonly submittedCode?: CanonicalPromotionCode;
  readonly today: string;
};

/** What a reservation page renders inside its content boundary. */
type ReservationPageContent<PageData, Values, HeldPrice> =
  | {
      readonly kind: "form";
      readonly form: ReservationPageForm<PageData, Values, HeldPrice>;
      /** The offerings the page's structured data lists. */
      readonly offerings: ReadonlyArray<PublicPriceListOffering>;
    }
  | { readonly kind: "replaced"; readonly content: ReactNode };

type ReservationPageDefinition<
  Kind extends ReservationKind,
  PageData,
  Values extends ReservationCheckoutFormValues,
  HeldPrice = undefined,
> = {
  /**
   * The pages above this one, ending with it, when a landing page leads
   * here. The home page goes first on its own.
   */
  readonly breadcrumbs?: (
    locale: Locale
  ) => ReadonlyArray<PublicPageBreadcrumb>;
  readonly fallback: (locale: Locale) => ReactNode;
  readonly kind: Kind;
  /**
   * The page's public pathname, whose definition gives its title,
   * description and release gate.
   */
  readonly pathname: PublicPagePathname;
  /**
   * Whether a link's contact parameters (name, email, phone) open the
   * contact-details step on that contact. Without them only an explicit
   * `customer` parameter chooses the mode.
   */
  readonly prefillsContact: boolean;
  /**
   * The form values a link opens with, filled from the customer's last
   * reservation of the family where the family allows. A signed reservation
   * that can't reopen the form reads an empty link.
   */
  readonly read: (
    searchParams: SearchParamsRecord,
    scope: ReservationPageScope<PageData> & {
      readonly lastReservation:
        | CustomerLastReservationForKind<Kind>
        | undefined;
    }
  ) => Effect.Effect<Values>;
  /** What a signed reservation reopens, with the URL beside its token. */
  readonly restore: (
    reservation: ReservationForKind<Kind>,
    searchParams: SearchParamsRecord,
    scope: ReservationPageScope<PageData> & {
      readonly entryPack: RestoredReservation<Kind>["entryPack"];
    }
  ) => ReservationPageRestoration<Values>;
  /**
   * The price a Pay edit keeps showing from its verified hold, or none once
   * the form opens on another booking. A family without it shows current
   * prices.
   */
  readonly holdPrice?: (
    hold: Pick<RestoredReservation<Kind>, "payState"> & {
      readonly selection: CheckoutPeopleSelection;
    },
    opened: {
      readonly contactEmail?: string;
      /** The attendees an email verification brought back, if one did. */
      readonly draft?: CheckoutPeopleSelection;
      readonly values: Values;
    }
  ) => HeldPrice | undefined;
  /** The prices and availability the form reads first for its values. */
  readonly preload: (
    values: Values,
    scope: ReservationPageScope<PageData>
  ) => {
    readonly advertisedPrices: ReadonlyArray<AdvertisedPriceRequest>;
    readonly availability: ReadonlyArray<WorkspaceAvailabilityQuery>;
  };
  /**
   * The public prices the structured data needs. They load with the form's
   * own, which cover them unless the page has a submitted code or opens on
   * another selection.
   */
  readonly offeringPrices: (
    values: Values,
    scope: PublicReservationPageScope<PageData>
  ) => ReadonlyArray<AdvertisedPriceRequest>;
  /** The offerings the structured data lists, priced from the preload. */
  readonly offerings: (
    values: Values,
    advertisedPrices: ReadonlyArray<PreloadedAdvertisedPrice>,
    scope: PublicReservationPageScope<PageData>
  ) => ReadonlyArray<PublicPriceListOffering>;
  readonly renderForm: (
    form: ReservationPageForm<PageData, Values, HeldPrice>
  ) => ReactNode;
  /** Resolves visitor-specific data before selecting and preloading the form. */
  readonly loadFormPageData?: (
    pageData: PageData,
    context: Pick<
      ReservationPageRequest<Kind, PageData>,
      "checkoutAccount" | "locale" | "restoredReservation" | "searchParams"
    > & {
      readonly verifiedContactReturn: boolean;
    }
  ) => Promise<PageData>;
  /**
   * Loads data that depends on neither the customer's account nor the
   * restored reservation, such as a release gate, alongside them. A
   * rejection fails the page. A family without such data passes
   * `withoutPageData`.
   */
  readonly loadPageData: () => Promise<PageData>;
};

/** The page-data loader of a family whose page needs none. */
export const withoutPageData = async (): Promise<undefined> => undefined;

type LocalizedReservationPageProps = {
  readonly searchParams: Promise<SearchParamsRecord>;
};

export const loadRestoredReservation = Effect.fn(
  "reservationPage.loadRestoredReservation"
)(function* <Kind extends ReservationKind>(
  token: string | undefined,
  locale: Locale,
  kind: Kind
) {
  if (!token) return undefined;

  const payState = Option.getOrUndefined(
    yield* restorePayState(token, locale, kind).pipe(Effect.option)
  );
  if (!payState) return undefined;
  const { reservation } = payState;
  // The token opens only for this family; another family restores nothing.
  if (
    !isReservationForKind(reservation, kind) ||
    !isPayStateForKind(payState, kind)
  ) {
    return undefined;
  }

  const usesPeopleSelection =
    payState.reservation.kind === "office" ||
    payState.reservation.kind === "table";
  const officeSelection = usesPeopleSelection
    ? Option.getOrUndefined(
        yield* findCheckoutPeopleSelectionForVisitor({
          payStateToken: token,
          locale,
        }).pipe(
          Effect.provide(checkoutPeopleSelectionForVisitorServices),
          Effect.orElseSucceed(() => Option.none())
        )
      )
    : undefined;

  // A new form cannot replace a hold whose guest list it cannot verify.
  if (usesPeopleSelection && !officeSelection) return undefined;

  return {
    checkoutSessionId: payState.checkoutSessionId,
    ...("entryPack" in payState.quote &&
      payState.quote.entryPack && {
        entryPack: {
          passId: payState.quote.entryPack.passId,
          reservationId: payState.orderId,
        },
      }),
    officeSelection,
    payState,
    reservation,
    replacementToken: token,
    // Restored requested intent (or the applied code on older tokens) wins
    // over a fresh public discount-code query parameter.
    submittedCode: payState.requestedDiscountCode ?? payState.submittedCode,
  } satisfies RestoredReservation<Kind>;
});

/**
 * Opens the contact details a signed-out customer typed before verifying the
 * email, for the page in `locale`. An expired or foreign token leaves the form
 * as it would otherwise open.
 */
const loadCheckoutContact = (token: string | undefined, locale: Locale) =>
  token
    ? checkoutContactReturnState
        .open(token, locale)
        .pipe(
          Effect.provide(SealedStateKeys.Default),
          Effect.option,
          Effect.map(Option.getOrUndefined)
        )
    : Effect.succeed(undefined);

const getCheckoutAccountEmail = <Kind extends ReservationKind>(
  account: ReservationCheckoutAccount<Kind>
) => {
  switch (account.status) {
    case "linked":
      return account.customer.contact.email;
    case "profile-missing":
      return account.email;
    case "review-account":
      return account.contact.email;
    default:
      return undefined;
  }
};

const getCheckoutSelectionPath = (
  locale: Locale,
  pathname: PublicPagePathname,
  searchParams: SearchParamsRecord,
  { keepCheckoutContact = false, keepPayState = true } = {}
) => {
  const params = toURLSearchParams(searchParams);
  if (!keepCheckoutContact) params.delete(checkoutContactQueryParam);
  if (!keepPayState) params.delete(payStateTokenQueryParam);
  params.delete(reservationCheckoutStepQueryParam);
  const search = params.toString();
  return `/${locale}${pathname}${search ? `?${search}` : ""}`;
};

export function createReservationPage<
  const Kind extends ReservationKind,
  Values extends ReservationCheckoutFormValues,
  PageData = undefined,
  HeldPrice = undefined,
>(definition: ReservationPageDefinition<Kind, PageData, Values, HeldPrice>) {
  const generateMetadata = publicPageMetadata(definition.pathname);

  async function Page({ searchParams }: LocalizedReservationPageProps) {
    return runWithRequestLocale(async (locale) => {
      const title = publicPageDefinitions[definition.pathname].title(
        {},
        { locale }
      );
      return (
        <ReservationPage
          breadcrumbs={definition.breadcrumbs?.(locale)}
          fallback={definition.fallback(locale)}
          heading={
            <AgentBookingWhenEnabled
              fallback={<ReservationPageTitle title={title} />}
            >
              <ReservationPageTitle title={title} visuallyHidden />
              <AgentBookingBanner locale={locale} />
            </AgentBookingWhenEnabled>
          }
          locale={locale}
        >
          <ReservationPageRequestContent
            definition={definition}
            searchParams={searchParams}
          />
        </ReservationPage>
      );
    });
  }

  return {
    generateMetadata,
    /**
     * The content the page renders for a loaded request, before it becomes
     * elements. The page provides the live preloads.
     */
    loadContent: (request: ReservationPageRequest<Kind, PageData>) =>
      loadReservationPageContent(definition, request),
    Page,
  };
}

async function ReservationPageRequestContent<
  Kind extends ReservationKind,
  PageData,
  Values extends ReservationCheckoutFormValues,
  HeldPrice,
>({
  definition,
  searchParams,
}: {
  readonly definition: ReservationPageDefinition<
    Kind,
    PageData,
    Values,
    HeldPrice
  >;
  readonly searchParams: Promise<SearchParamsRecord>;
}) {
  await connection();
  // The release gate may read the request subject, so it stays out of the
  // prerendered shell. Disabled pages stream the not-found boundary instead.
  await requirePublishedPublicPage(definition.pathname);
  const resolvedSearchParams = await searchParams;

  return runWithRequestLocale(async (locale) => {
    const payStateToken = getSearchParam(
      resolvedSearchParams,
      payStateTokenQueryParam
    );
    const checkoutContactToken = getSearchParam(
      resolvedSearchParams,
      checkoutContactQueryParam
    );
    const normalizedCode = await normalizeSubmittedPromotionCode({
      submittedCode: getSearchParam(
        resolvedSearchParams,
        discountCodeQueryParam
      ),
    }).pipe(
      Effect.orElseSucceed(() => Option.none()),
      runWorkspaceEffect(`reservation.${definition.kind}.normalize-code`)
    );
    // The restore, contact, account, and page data loads are independent.
    const [restoredReservation, checkoutContact, checkoutAccount, pageData] =
      await Promise.all([
        loadRestoredReservation(payStateToken, locale, definition.kind).pipe(
          runWorkspaceEffect(`reservation.${definition.kind}.load-state`)
        ),
        loadCheckoutContact(checkoutContactToken, locale).pipe(
          runWorkspaceEffect(`reservation.${definition.kind}.load-contact`)
        ),
        loadReservationCheckoutAccount(definition.kind),
        definition.loadPageData(),
      ]);

    if (definition.kind === "table" && payStateToken && !restoredReservation) {
      // A fresh form must not carry an unverified hold through sign-in.
      redirect(
        getCheckoutSelectionPath(
          locale,
          definition.pathname,
          resolvedSearchParams,
          {
            keepPayState: false,
          }
        )
      );
    }

    const contactMatchesAccount =
      checkoutContact !== undefined &&
      getCheckoutAccountEmail(checkoutAccount)?.toLowerCase() ===
        checkoutContact.email.toLowerCase();
    const usesPeopleSelection =
      definition.kind === "office" || definition.kind === "table";
    let checkoutPeopleSelection: CheckoutPeopleSelection | undefined;
    if (checkoutContact?.officeSelectionId) {
      if (usesPeopleSelection && contactMatchesAccount) {
        checkoutPeopleSelection = await loadCheckoutPeopleSelection(
          checkoutContact.officeSelectionId
        ).pipe(
          Effect.provide(SealedStateKeys.Default),
          runWorkspaceEffect(
            `reservation.${definition.kind}.load-checkout-selection`
          )
        );
      }
      if (!checkoutPeopleSelection) {
        // An expired draft or another browser must choose its own attendees.
        redirect(
          getCheckoutSelectionPath(
            locale,
            definition.pathname,
            resolvedSearchParams
          )
        );
      }
    } else if (
      usesPeopleSelection &&
      checkoutContactToken &&
      (!contactMatchesAccount ||
        getReservationCheckoutStep(
          getSearchParam(
            resolvedSearchParams,
            reservationCheckoutStepQueryParam
          )
        ) === "contact")
    ) {
      // An older return can prefill the verified contact but cannot confirm attendees.
      redirect(
        getCheckoutSelectionPath(
          locale,
          definition.pathname,
          resolvedSearchParams,
          { keepCheckoutContact: contactMatchesAccount }
        )
      );
    }

    const formPageData = definition.loadFormPageData
      ? await definition.loadFormPageData(pageData, {
          checkoutAccount,
          locale,
          restoredReservation,
          searchParams: resolvedSearchParams,
          verifiedContactReturn: contactMatchesAccount,
        })
      : pageData;
    const content = await loadReservationPageContent(definition, {
      checkoutAccount,
      checkoutContact,
      checkoutPeopleSelection,
      locale,
      pageData: formPageData,
      restoredReservation,
      searchParams: resolvedSearchParams,
      // A restored checkout keeps its own discount intent, even none.
      submittedCode: restoredReservation
        ? restoredReservation.submittedCode
        : Option.getOrUndefined(normalizedCode),
    }).pipe(
      Effect.provide(ReservationPagePreloads.Default),
      runWorkspaceEffect(`reservation.${definition.kind}.load-content`, {
        boundary: "page",
      })
    );

    if (content.kind === "replaced") return content.content;
    return (
      <>
        <PublicOfferingsStructuredData
          locale={locale}
          offerings={content.offerings}
        />
        {definition.renderForm(content.form)}
      </>
    );
  });
}

/**
 * The selection the form opens on: the family's restored values, its
 * replacement content, or the link's selection.
 */
const loadReservationPageSelection = Effect.fnUntraced(function* <
  Kind extends ReservationKind,
  PageData,
  Values extends ReservationCheckoutFormValues,
  HeldPrice,
>(
  definition: ReservationPageDefinition<Kind, PageData, Values, HeldPrice>,
  request: ReservationPageRequest<Kind, PageData>,
  scope: ReservationPageScope<PageData>
) {
  const { restoredReservation } = request;
  const restoration = restoredReservation
    ? definition.restore(
        restoredReservation.reservation,
        restoredReservation.officeSelection?.kind === "seats"
          ? { ...request.searchParams, seats: undefined }
          : request.searchParams,
        { ...scope, entryPack: restoredReservation.entryPack }
      )
    : undefined;
  if (restoration?.kind === "replaced" || restoration?.kind === "restored") {
    return restoration;
  }

  // A signed reservation decides the page even once it can't reopen the
  // form: its fallback reads no public query values, neither a selection
  // nor a contact mode.
  const fallbackParams = restoredReservation ? {} : request.searchParams;
  // An expired table slot still has a signed party size, including guests
  // without an invitation. Only its date and times need replacing.
  const values = yield* definition.read(
    restoredReservation &&
      isReservationForKind(restoredReservation.reservation, "table")
      ? { seats: String(restoredReservation.reservation.seats) }
      : fallbackParams,
    {
      ...scope,
      lastReservation: getCheckoutAccountLastReservation(
        request.checkoutAccount
      ),
    }
  );
  return { kind: "read", values } as const;
});

// A page has no action or route boundary to populate CurrentAgentTraffic.
// Unrecognized requests and interactive agents keep the ordinary preload.
const skipAvailabilityPreload = currentRequestHeaders.pipe(
  Effect.map((headers) => {
    const { category } = classifyAgentTraffic(headers);
    return (
      category === "search_crawler" ||
      category === "ai_search_crawler" ||
      category === "ai_training_crawler" ||
      category === "other_bot"
    );
  }),
  Effect.orElseSucceed(() => false)
);

/**
 * The reservation page recipe: the family's selection, restored or read from
 * the link, the contact-details step, both preloads side by side, and the
 * offerings priced from them.
 */
const loadReservationPageContent = Effect.fn("reservationPage.loadContent")(
  function* <
    Kind extends ReservationKind,
    PageData,
    Values extends ReservationCheckoutFormValues,
    HeldPrice,
  >(
    definition: ReservationPageDefinition<Kind, PageData, Values, HeldPrice>,
    request: ReservationPageRequest<Kind, PageData>
  ) {
    const { checkoutAccount, locale, pageData, restoredReservation } = request;
    const scope: ReservationPageScope<PageData> = {
      locale,
      pageData,
      submittedCode: request.submittedCode,
      today: getCurrentWorkspaceDate().toString(),
    };
    const selection = yield* loadReservationPageSelection(
      definition,
      request,
      scope
    );
    if (selection.kind === "replaced") {
      return {
        kind: "replaced",
        content: selection.content,
      } satisfies ReservationPageContent<PageData, Values, HeldPrice>;
    }

    const { checkoutCustomer: seededCustomer, initialValues } =
      getReservationCheckoutCustomerForm({
        account: checkoutAccount,
        checkoutContact: request.checkoutContact,
        queryMode: restoredReservation
          ? undefined
          : getReservationCustomerQueryMode(request.searchParams, {
              prefillsContact: definition.prefillsContact,
            }),
        restored: selection.kind === "restored",
        values: selection.values,
      });
    const checkoutCustomer =
      seededCustomer.status === "profile-missing" &&
      (definition.kind === "office" || definition.kind === "table") &&
      !request.checkoutPeopleSelection
        ? { ...seededCustomer, continuesCheckout: false }
        : seededCustomer;

    // A Team Table hold can still be replaced after its slot has ended.
    // Clearing the old time must keep the hold's verified attendees.
    const restoredPeopleSelection =
      selection.kind === "restored" || definition.kind === "table"
        ? restoredReservation?.officeSelection
        : undefined;
    // The verified draft carries attendance. Dates come from the restored form selection.
    const draft = request.checkoutPeopleSelection;
    const heldPrice =
      restoredReservation && restoredPeopleSelection
        ? definition.holdPrice?.(
            {
              payState: restoredReservation.payState,
              selection: restoredPeopleSelection,
            },
            {
              contactEmail: request.checkoutContact?.email,
              draft,
              values: initialValues,
            }
          )
        : undefined;

    const replacementToken = restoredReservation?.replacementToken;
    const preload = definition.preload(initialValues, scope);
    const { submittedCode: _submittedCode, ...publicScope } = scope;
    const offeringPrices = definition
      .offeringPrices(initialValues, publicScope)
      .filter(
        (request) =>
          findAdvertisedPriceRequestIndex(preload.advertisedPrices, request) ===
          -1
      );
    const preloads = yield* ReservationPagePreloads;
    const skipAvailability = yield* skipAvailabilityPreload;
    const [initialAdvertisedPrices, initialAvailability] = yield* Effect.all(
      [
        preloads.advertisedPrices([
          ...preload.advertisedPrices,
          ...offeringPrices,
        ]),
        skipAvailability
          ? Effect.succeed([])
          : preloads.availability({
              queries: preload.availability,
              replacementToken,
            }),
      ],
      { concurrency: "unbounded" }
    );

    return {
      kind: "form",
      form: {
        checkoutCustomer,
        // A kept price belongs to the hold's own attendees.
        checkoutPeopleSelection: heldPrice
          ? restoredPeopleSelection
          : (draft ?? restoredPeopleSelection),
        checkoutSessionId: restoredReservation?.checkoutSessionId,
        heldPrice,
        initialAdvertisedPrices,
        initialAvailability,
        initialValues,
        locale,
        pageData,
        replacementToken,
        submittedCode: scope.submittedCode,
        today: scope.today,
      },
      offerings: definition.offerings(
        initialValues,
        initialAdvertisedPrices,
        publicScope
      ),
    } satisfies ReservationPageContent<PageData, Values, HeldPrice>;
  }
);
