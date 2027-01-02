import {
  getOfficeReservationDayCount,
  type OfficeReservationDetails,
} from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { readQuotedOfficeSelection } from "@deskohub/workspace-domain/features/reservation/office-selection-link";
import { Data, Duration, Effect, Option, Schema } from "effect";
import {
  agentToolMoneySchema,
  toAgentToolMoney,
} from "@/features/agent-tools/agent-tool-money";
import { type Locale, m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import type { ReservationFormSubmission } from "@/features/reservation/components/reservation-checkout-form";
import { workspaceReservationKindSchema } from "@/features/reservation/reservation-kind";
import { runWorkspaceBrowserEffectUntilAbort } from "@/shared/browser/workspace-browser-effect";
import type { InvalidFormField } from "@/shared/utils/form-field-errors";
import {
  AgentToolRequestError,
  callAgentTool,
  type PublishedAgentTool,
  quotePassForPreparation,
} from "./agent-tool-mcp-client";
import {
  prepareReservationToolDescription,
  prepareReservationToolName,
} from "./prepare-reservation-site-tool-description";
import {
  registerSiteTool,
  runSiteToolCall,
  withPageLocale,
} from "./register-site-tools";
import {
  getReservationForm,
  subscribeReservationForm,
} from "./site-tool-catalog";
import type {
  SiteToolEntryPackQuote,
  SiteToolReservationForm,
  SiteToolReservationFormHandle,
  SiteToolReservationIntent,
} from "./use-prepare-reservation-site-tool";
import type { ModelContext } from "./webmcp";

export const marketingConsentInputDescription =
  "Optional. Set to true only when the customer has explicitly asked, in this conversation, to receive Deskohub Workspace marketing communication (occasional news, event invitations and offers by email). Never infer it from other requests, never default it, and never set it on the customer's behalf. Otherwise omit it. Omitting it or sending false records no consent and never withdraws a consent the customer gave earlier.";

/**
 * The quote tool's published input plus the optional `marketingConsent`. It
 * has no default and isn't required: an omitted value is no consent, which
 * the tool enforces itself because browsers don't fill in defaults.
 */
export const getPrepareReservationInputSchema = (
  quoteTool: PublishedAgentTool
) => ({
  ...quoteTool.inputSchema,
  properties: {
    ...quoteTool.inputSchema.properties,
    marketingConsent: {
      type: "boolean",
      description: marketingConsentInputDescription,
    },
  },
});

// A selection's availability and price normally settle within seconds; the
// bound covers the slower provider timeouts outside production.
const formReadinessTimeout = Duration.seconds(45);

// The quote's link opens the reservation page on the validated selection;
// its other fields are the summary the result repeats.
const quoteSchema = Schema.StructWithRest(
  Schema.Struct({
    family: workspaceReservationKindSchema,
    reservation_url: Schema.String,
    advertised_price_token: Schema.optionalKey(Schema.NonEmptyString),
  }),
  [Schema.Record(Schema.String, Schema.Json)]
);

type Quote = typeof quoteSchema.Type;

const contactFieldRoots = new Set([
  "name",
  "email",
  "emailConfirmation",
  "phone",
  "billing",
]);

type MarketingConsentOutcome =
  | "submitted"
  | "not_submitted"
  | "already_granted";

/** Registers `prepare_reservation` for the mounted form until `signal` aborts. */
export const registerPrepareReservationSiteTool = ({
  form,
  modelContext,
  quoteTool,
  signal,
}: {
  readonly form: SiteToolReservationFormHandle;
  readonly modelContext: ModelContext;
  readonly quoteTool: PublishedAgentTool;
  readonly signal: AbortSignal;
}) =>
  registerSiteTool(
    modelContext,
    {
      name: prepareReservationToolName,
      title: m.siteToolPrepareReservationTitle(
        {},
        { locale: form.current().locale }
      ),
      description: prepareReservationToolDescription,
      inputSchema: getPrepareReservationInputSchema(quoteTool),
      annotations: { readOnlyHint: false, consequentialHint: true },
      execute: (input, options) =>
        prepareReservation({ form, input, quoteTool }).pipe(
          runSiteToolCall(
            "agent-tools.site-tool.prepare_reservation",
            form.current().locale,
            options?.signal,
            // Its one request is the quote, before the form submits anything.
            { changesSomething: false }
          )
        ),
    },
    signal
  ).pipe(
    runWorkspaceBrowserEffectUntilAbort(
      "agent-tools.site-tool.prepare_reservation.register",
      signal
    )
  );

/**
 * Quotes the selection through `get_quote`, which validates it and returns
 * the reservation link, then drives the matching reservation form through its
 * own submit path. Only the literal `true` gives marketing consent.
 */
const prepareReservation = ({
  form,
  input: { marketingConsent, ...selection },
  quoteTool,
}: {
  readonly form: SiteToolReservationFormHandle;
  readonly input: Schema.JsonObject;
  readonly quoteTool: PublishedAgentTool;
}) => {
  const locale = form.current().locale;
  const funded = Object.hasOwn(selection, "pass_id");
  const quote = funded
    ? quotePassForPreparation({ ...selection, locale })
    : callAgentTool(
        quoteTool.name,
        withPageLocale(quoteTool, selection, locale)
      );
  return quote.pipe(
    // A quote's typed error is the tool's result as it stands.
    Effect.filterOrFail(
      isQuoted,
      ({ structuredContent }) =>
        new PreparationStopped({ result: structuredContent })
    ),
    Effect.flatMap(({ structuredContent }) =>
      decodeQuote(structuredContent).pipe(
        Effect.mapError((cause) => new AgentToolRequestError({ cause }))
      )
    ),
    Effect.flatMap(
      Effect.fnUntraced(function* (quote) {
        const passId = Schema.decodeUnknownOption(orderIdSchema)(
          selection.pass_id
        );
        const token = quote.advertised_price_token;
        if (
          funded &&
          (Option.isNone(passId) || !token || quote.family !== "cowork")
        ) {
          return yield* new AgentToolRequestError({});
        }
        return yield* prepareQuotedReservation({
          form,
          quote,
          ...(funded &&
            Option.isSome(passId) &&
            token && {
              entryPackQuote: { passId: passId.value, token },
            }),
          requestsMarketingConsent: marketingConsent === true,
        });
      })
    ),
    Effect.catchTag("PreparationStopped", ({ result }) =>
      Effect.succeed(result)
    )
  );
};

type AgentToolCall = Effect.Success<ReturnType<typeof callAgentTool>>;

const isQuoted = (
  call: AgentToolCall
): call is Exclude<AgentToolCall, { readonly isError: true }> =>
  call.isError !== true;

/** A stage ended the preparation early with the result the agent gets. */
class PreparationStopped extends Data.TaggedError("PreparationStopped")<{
  readonly result: unknown;
}> {}

const decodeQuote = Schema.decodeUnknownEffect(quoteSchema);

type PreparationRequest = {
  /** The form on the page the agent called the tool from. */
  readonly form: SiteToolReservationFormHandle;
  readonly quote: Quote;
  readonly entryPackQuote?: SiteToolEntryPackQuote;
  readonly requestsMarketingConsent: boolean;
};

const prepareQuotedReservation = (request: PreparationRequest) =>
  Effect.succeed(request).pipe(
    Effect.let("locale", ({ form }) => form.current().locale),
    Effect.let(
      "link",
      ({ quote }) => new URL(quote.reservation_url, window.location.origin)
    ),
    Effect.bind("requestedOffice", getRequestedOffice),
    Effect.bind("preparedForm", awaitSettledReservationForm),
    Effect.let("settled", ({ preparedForm }) => preparedForm.settled),
    Effect.tap(stopUnlessBookable),
    Effect.bind("marketingConsentSource", giveRequestedMarketingConsent),
    Effect.let("marketingConsent", ({ settled }) =>
      getMarketingConsentOutcome(settled)
    ),
    Effect.bind(
      "submission",
      ({ marketingConsentSource, settled, preparedForm }) =>
        Effect.promise(() =>
          settled.submit(marketingConsentSource, preparedForm.intent)
        )
    ),
    Effect.map(toPrepareReservationResult)
  );

type QuotedOfficeSelection = NonNullable<
  ReturnType<typeof readQuotedOfficeSelection>
>;

const getRequestedOffice = ({
  quote,
  link,
  locale,
}: {
  readonly quote: Quote;
  readonly link: URL;
  readonly locale: Locale;
}) => {
  if (quote.family !== "office") return Effect.succeed(undefined);
  const requested = readQuotedOfficeSelection(link.searchParams);
  return requested
    ? Effect.succeed(requested)
    : Effect.fail(
        new PreparationStopped({
          result: siteToolError(
            "invalid_selection",
            m.reservationErrorMessage({}, { locale })
          ),
        })
      );
};

const matchesOfficeSelection = (
  office: Pick<OfficeReservationDetails, "startsOn" | "endsOn" | "seats">,
  requested: QuotedOfficeSelection
) =>
  office.startsOn === requested.startsOn &&
  office.seats === requested.seats &&
  getOfficeReservationDayCount(office) === requested.dayCount;

/**
 * The matching reservation form once the link's selection is on it and its
 * availability and price have settled. A selection in another family opens
 * that family's page and continues on the form mounted there, all within one
 * bounded wait.
 */
const awaitSettledReservationForm = ({
  form,
  link,
  locale,
  quote,
  entryPackQuote,
}: PreparationRequest & { readonly link: URL; readonly locale: Locale }) =>
  Effect.sync(() => openReservationPage({ form, link, quote })).pipe(
    Effect.andThen(awaitReservationForm(quote.family)),
    Effect.flatMap((matching) =>
      settleSelection({ form: matching, link, entryPackQuote }).pipe(
        Effect.map((selectionIsCurrent) => ({
          settled: matching.current(),
          intent: {
            ...(entryPackQuote && { entryPackQuote }),
            isCurrent: () =>
              getReservationForm() === matching &&
              matching.current().entryPackId === entryPackQuote?.passId &&
              selectionIsCurrent(),
          },
        }))
      )
    ),
    Effect.timeoutOrElse({
      duration: formReadinessTimeout,
      orElse: () =>
        Effect.fail(
          new PreparationStopped({
            result: siteToolError(
              "form_not_ready",
              m.siteToolFormNotReady({}, { locale })
            ),
          })
        ),
    })
  );

const openReservationPage = ({
  form,
  link,
  quote,
}: Pick<PreparationRequest, "form" | "quote"> & { readonly link: URL }) => {
  const page = form.current();
  if (page.kind !== quote.family) {
    page.openReservationPage(quote.family, link.searchParams);
  }
};

/** The published reservation form for `kind`, waiting until one mounts. */
const awaitReservationForm = (kind: SiteToolReservationForm["kind"]) =>
  Effect.callback<SiteToolReservationFormHandle>((resume) => {
    const resumeWithMatchingForm = () => {
      const form = getReservationForm();
      if (form?.current().kind !== kind) return false;
      resume(Effect.succeed(form));
      return true;
    };
    if (resumeWithMatchingForm()) return;
    const unsubscribe = subscribeReservationForm(() =>
      // A form publishes itself while its page mounts. Drive it only once that
      // commit's effects, including its form state's own mount, have run.
      queueMicrotask(() => {
        if (resumeWithMatchingForm()) unsubscribe();
      })
    );
    return Effect.sync(unsubscribe);
  });

/** Puts the link's selection on the form and waits for it to settle. */
const settleSelection = ({
  form,
  link,
  entryPackQuote,
}: {
  readonly form: SiteToolReservationFormHandle;
  readonly link: URL;
  readonly entryPackQuote: SiteToolEntryPackQuote | undefined;
}) =>
  Effect.sync(() => {
    const current = form.current();
    const selectionChanged = current.applySelection(link.searchParams);
    const fundingChanged =
      entryPackQuote && current.applyEntryPack?.(entryPackQuote.passId);
    return {
      changed: selectionChanged || fundingChanged === true,
      selectionIsCurrent: current.captureSelection(link.searchParams),
    };
  }).pipe(
    Effect.flatMap(({ changed, selectionIsCurrent }) =>
      awaitReadiness(form).pipe(
        // A changed selection renders as pending before it settles.
        Effect.when(
          Effect.sync(() => changed || form.current().readiness.isPending)
        ),
        Effect.as(selectionIsCurrent)
      )
    )
  );

/**
 * Waits for the next commit, then for every later one while the form is
 * pending. Each commit's listener subscribes to the next one before it
 * returns, so a form that settles over commits in quick succession, as when
 * the price and availability resolve together, never slips past the wait.
 */
const awaitReadiness = (form: SiteToolReservationFormHandle) =>
  Effect.callback<void>((resume) => {
    let stop = form.onNextCommit(function wake() {
      if (form.current().readiness.isPending) {
        stop = form.onNextCommit(wake);
        return;
      }
      resume(Effect.void);
    });
    return Effect.sync(() => stop());
  });

const stopUnlessBookable = ({
  entryPackQuote,
  preparedForm,
  requestedOffice,
  settled,
}: {
  readonly entryPackQuote?: SiteToolEntryPackQuote;
  readonly preparedForm: { readonly intent: SiteToolReservationIntent };
  readonly requestedOffice: QuotedOfficeSelection | undefined;
  readonly settled: SiteToolReservationForm;
}) => {
  if (settled.entryPackId !== entryPackQuote?.passId) {
    return Effect.fail(
      new PreparationStopped({
        result: siteToolError(
          "selection_unavailable",
          m.coworkEntryPackUnavailableDescription(
            {},
            { locale: settled.locale }
          )
        ),
      })
    );
  }
  return Option.match(getUnbookableResult(settled, requestedOffice), {
    onNone: () =>
      preparedForm.intent.isCurrent()
        ? Effect.void
        : Effect.fail(
            new PreparationStopped({
              result: siteToolError(
                "selection_unavailable",
                m.reservationErrorMessage({}, { locale: settled.locale })
              ),
            })
          ),
    onSome: (result) => Effect.fail(new PreparationStopped({ result })),
  });
};

// The submit button stays disabled in both cases, so the tool stops too.
const getUnbookableResult = (
  { locale, officeSelection, readiness }: SiteToolReservationForm,
  requestedOffice: QuotedOfficeSelection | undefined
) => {
  if (readiness.unavailableMessage) {
    return Option.some(
      siteToolError("selection_unavailable", readiness.unavailableMessage)
    );
  }
  if (
    requestedOffice &&
    (!officeSelection ||
      !matchesOfficeSelection(officeSelection, requestedOffice))
  ) {
    return Option.some(
      siteToolError(
        "selection_unavailable",
        m.reservationOfficeUnavailable({}, { locale })
      )
    );
  }
  if (readiness.priceError) {
    return Option.some(
      siteToolError(
        "price_unavailable",
        m.reservationAdvertisedPriceError({}, { locale })
      )
    );
  }
  return Option.none();
};

/**
 * Ticks the form's own checkbox when the customer asked for marketing
 * communication and the form asks for it, and labels that consent as the site
 * tool's, even on a box that was already ticked: the request is the agent's.
 * Without the request, a box the customer ticked stays theirs.
 */
const giveRequestedMarketingConsent = ({
  requestsMarketingConsent,
  settled,
}: {
  readonly requestsMarketingConsent: boolean;
  readonly settled: SiteToolReservationForm;
}) =>
  Effect.sync(() => {
    if (!requestsMarketingConsent || !settled.asksMarketingConsent) {
      return undefined;
    }
    settled.giveMarketingConsent();
    return "site_tool" as const;
  });

/** What the submission says about marketing consent; `submitted` isn't a row change. */
const getMarketingConsentOutcome = (
  form: SiteToolReservationForm
): MarketingConsentOutcome => {
  if (!form.asksMarketingConsent) return "already_granted";
  return form.hasMarketingConsent() ? "submitted" : "not_submitted";
};

const toPrepareReservationResult = ({
  entryPackQuote,
  locale,
  marketingConsent,
  quote: { reservation_url: _link, advertised_price_token: _token, ...summary },
  requestedOffice,
  submission,
}: {
  readonly entryPackQuote?: SiteToolEntryPackQuote;
  readonly locale: Locale;
  readonly marketingConsent: MarketingConsentOutcome;
  readonly quote: Quote;
  readonly requestedOffice: QuotedOfficeSelection | undefined;
  readonly submission: ReservationFormSubmission;
}) => {
  switch (submission.status) {
    case "ready":
    case "pricing_changed": {
      if (requestedOffice) {
        const prepared = submission.preparedOffice;
        if (!prepared || !matchesOfficeSelection(prepared, requestedOffice)) {
          return siteToolError(
            "checkout_failed",
            m.reservationErrorMessage({}, { locale })
          );
        }
        const total = toAgentToolMoney(prepared.total);
        const quotedTotal = Schema.decodeUnknownOption(agentToolMoneySchema)(
          summary.total
        );
        const matchesQuote =
          Option.isSome(quotedTotal) &&
          quotedTotal.value.amount === total.amount &&
          quotedTotal.value.currency === total.currency;
        const {
          regular_price: _regularPrice,
          discount: _discount,
          ...officeSummary
        } = summary;
        return {
          status: matchesQuote ? submission.status : "pricing_changed",
          pay_url: new URL(submission.redirectUrl, window.location.origin).href,
          expires_at: submission.expiresAt,
          summary: {
            ...officeSummary,
            starts_on: prepared.startsOn,
            ends_on: prepared.endsOn,
            seats: prepared.seats,
            total,
            ...(prepared.regularPrice && {
              regular_price: toAgentToolMoney(prepared.regularPrice),
            }),
            ...(prepared.discount && {
              discount: toAgentToolMoney(prepared.discount),
            }),
          },
          marketingConsent,
        };
      }
      const {
        total: _total,
        discount: _discount,
        regular_price: _regularPrice,
        ...selection
      } = summary;
      return {
        status: submission.status,
        pay_url: new URL(submission.redirectUrl, window.location.origin).href,
        expires_at: submission.expiresAt,
        summary:
          entryPackQuote && submission.status === "pricing_changed"
            ? selection
            : summary,
        marketingConsent,
      };
    }
    case "existing_booking":
      return {
        status: submission.status,
        booking_url: new URL(submission.redirectUrl, window.location.origin)
          .href,
      };
    case "error":
      return siteToolError("checkout_failed", submission.message);
    case "email-verification":
      return siteToolError(
        "email_verification_required",
        m.siteToolEmailVerificationRequired({}, { locale })
      );
    case "invalid": {
      const { fields } = submission;
      return fields.every(({ name }) =>
        contactFieldRoots.has(name.split(".")[0] ?? name)
      )
        ? siteToolError(
            "contact_details_required",
            m.siteToolContactDetailsRequired({}, { locale }),
            { missing_fields: fields.map(({ name }) => name) }
          )
        : siteToolError(
            "invalid_selection",
            fields.find(({ message }) => message)?.message ??
              m.reservationErrorMessage({}, { locale }),
            { fields }
          );
    }
  }
};

/** A typed tool error in the shape `/api/mcp` tools return. */
const siteToolError = (
  code: string,
  message: string,
  details: {
    readonly missing_fields?: readonly string[];
    readonly fields?: readonly InvalidFormField[];
  } = {}
) => ({ error: { code, message, ...details } });
