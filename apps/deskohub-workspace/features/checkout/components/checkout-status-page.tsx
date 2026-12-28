import { getOrderAccessUpdate } from "@deskohub/workspace-domain/features/checkout/access-update";
import { coworkSelectionLink } from "@deskohub/workspace-domain/features/reservation/cowork-selection-link";
import { meetingRoomSelectionLink } from "@deskohub/workspace-domain/features/reservation/meeting-room-selection-link";
import { officeSelectionLink } from "@deskohub/workspace-domain/features/reservation/office-selection-link";
import {
  getSelectionPath,
  type ReservationSelection,
} from "@deskohub/workspace-domain/features/reservation/selection-path";
import { Match, Option } from "effect";
import { Undo2 } from "lucide-react";
import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import type { CheckoutStatusViewModel } from "@/features/checkout/backend/checkout";
import {
  type CheckoutStatusKind,
  checkoutStatusTraits,
  hasPendingCardDecline,
} from "@/features/checkout/checkout-status-kind";
import type { CheckoutStatusSummaryPresentation } from "@/features/checkout/checkout-status-summary-presentation";
import { getWorkspaceOfficeProductTitle } from "@/features/checkout/product-catalog.i18n";
import { getContactPageHref } from "@/features/contact/components/contact-page-link";
import { getCoworkCheckoutStatusSummary } from "@/features/cowork/components/cowork-checkout-status-summary";
import { type Locale, m } from "@/features/i18n";
import { getMeetingRoomCheckoutStatusSummary } from "@/features/meeting-room/components/meeting-room-checkout-status-summary";
import { getOfficeCheckoutStatusSummary } from "@/features/office/components/office-checkout-status-summary";
import {
  OfficeStatusPeopleList,
  type ResendOfficeInvitation,
} from "@/features/office/components/office-status-people";
import { ReservationAccessButton } from "@/features/reservation/components/reservation-access-button";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { formatReservationDisplayDate } from "@/features/reservation/reservation-date";
import {
  getCoworkReservationPath,
  getReservationStartPath,
  reservationAccessPath,
} from "@/features/reservation/routes";
import { getTableCheckoutStatusSummary } from "@/features/team-table/components/table-checkout-status-summary";
import { ReservationWithdrawalLink } from "@/features/withdrawal/components/reservation-withdrawal-link";
import type { ContractWithdrawalEntry } from "@/features/withdrawal/withdrawal-read-model";
import { Button } from "@/shared/components/ui/button";
import { formatMoney } from "@/shared/money/money";
import { formatInstantDateTime } from "@/shared/utils/date-time-format";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { parseInstant } from "@/shared/utils/temporal";
import { CheckoutFlowLayout } from "./checkout-flow-layout";
import type { CheckoutQrPayment } from "./checkout-qr-payment-details";
import {
  type AddCheckoutStatusInvitee,
  CheckoutStatusAddInviteeForm,
} from "./checkout-status-add-invitee-form";
import {
  type CheckoutStatusCopy,
  getCheckoutStatusCopy,
} from "./checkout-status-copy";
import {
  CheckoutStatusAnnouncement,
  CheckoutStatusHeadline,
} from "./checkout-status-headline";
import {
  CheckoutStatusPaymentMethods,
  type ContinueCheckoutPaymentAction,
} from "./checkout-status-payment-methods";
import { CheckoutStatusPaymentPageReopening } from "./checkout-status-payment-page-reopening";
import { CheckoutStatusPaymentRetry } from "./checkout-status-payment-retry";
import { ReservationCalendarDownload } from "./reservation-calendar-download";
import { WorkspaceTableMapView } from "./workspace-table-map-view";

type CheckoutStatusPageProps = {
  readonly addInvitees?: AddCheckoutStatusInvitee;
  readonly locale: Locale;
  readonly paymentMethods?: {
    readonly cardAvailable: boolean;
    readonly continuePaymentAction: ContinueCheckoutPaymentAction;
    readonly expiresAt: string;
    readonly qrPayment?: CheckoutQrPayment;
  };
  readonly presentation?: "page" | "modal";
  /** Sends an office invitee their invitation again, where the page can. */
  readonly resendInvitation?: ResendOfficeInvitation;
  readonly status: CheckoutStatusViewModel;
  /**
   * The reservation's online withdrawal: once the customer withdrew it reads
   * as cancelled; while they can withdraw, it shows the withdrawal link.
   */
  readonly withdrawal?: ContractWithdrawalEntry;
};

const livePaymentMethods = (
  methods: CheckoutStatusPageProps["paymentMethods"],
  status: CheckoutStatusKind,
  presentation: CheckoutStatusPageProps["presentation"],
  declined: boolean
) => {
  if (!methods || (presentation !== "page" && !declined)) return;
  if (status !== "pending" && status !== "payment_pending_delayed") return;
  const deadline = parseInstant(methods.expiresAt);
  if (
    Option.isSome(deadline) &&
    deadline.value.epochMilliseconds > Date.now()
  ) {
    return { ...methods, deadline: deadline.value };
  }
};

const getSummaryPresentation = (
  status: CheckoutStatusViewModel,
  locale: Locale,
  reservationPeople?: ReactNode
): CheckoutStatusSummaryPresentation | undefined =>
  status.summary
    ? Match.value(status.summary).pipe(
        Match.discriminatorsExhaustive("kind")({
          cowork: (summary) => getCoworkCheckoutStatusSummary(summary, locale),
          "meeting-room": (summary) =>
            getMeetingRoomCheckoutStatusSummary(summary, locale),
          office: (summary) =>
            getOfficeCheckoutStatusSummary(summary, locale, reservationPeople),
          table: (summary) =>
            getTableCheckoutStatusSummary(summary, locale, reservationPeople),
        })
      )
    : undefined;

/**
 * The contact page asking staff to change who is coming: the order reference
 * and date, then "Add:" and "Remove:" lines for the booker to fill in.
 */
const getPeopleChangeContactHref = (
  status: CheckoutReservationStatusViewModel,
  locale: Locale
) =>
  getContactPageHref(locale, {
    name: status.supportContactPrefill?.name,
    email: status.supportContactPrefill?.email,
    message: m.checkoutStatusPeopleChangeMessage(
      {
        reservationDetails: getContactReservationDetails(
          status,
          locale,
          getWorkspaceOfficeProductTitle(locale)
        ),
      },
      { locale }
    ),
  });

/**
 * The lines that identify an order in a message to staff: its reference,
 * then what it reserves and when. Without reconstructed details the order
 * reference alone identifies it.
 */
const getContactReservationDetails = (
  status: CheckoutStatusViewModel,
  locale: Locale,
  reservationTitle: string | undefined
) =>
  [
    m.checkoutStatusContactOrderReference(
      { orderId: status.orderId },
      { locale }
    ),
    ...(status.summary && reservationTitle
      ? [
          m.checkoutStatusContactReservation(
            {
              reservation: reservationTitle,
              date: formatReservationDisplayDate(
                status.summary.reservedFrom,
                locale
              ),
            },
            { locale }
          ),
        ]
      : []),
  ].join("\n");

const getSupportContactMessage = (
  status: CheckoutReservationStatusViewModel,
  locale: Locale,
  summaryPresentation: CheckoutStatusSummaryPresentation | undefined,
  topic: NonNullable<
    (typeof checkoutStatusTraits)[CheckoutStatusKind]["supportTopic"]
  >
) => {
  const reservationDetails = getContactReservationDetails(
    status,
    locale,
    summaryPresentation?.reservationTitle
  );

  const message = {
    fulfillment_failed: m.checkoutStatusFulfillmentFailedContactMessage,
    late_payment_review: m.checkoutStatusLatePaymentReviewContactMessage,
    payment_pending: m.checkoutStatusPaymentPendingContactMessage,
  }[topic];
  return message({ reservationDetails }, { locale });
};

/** What a finished reservation booked, without its date and time. */
const getRepeatSelection = (
  status: CheckoutStatusViewModel
): ReservationSelection | undefined => {
  if (status.status !== "fulfilled" || !status.summary) return undefined;

  return Match.value(status.summary).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (summary) => {
        const booked = coworkSelectionLink.fromStored(summary);
        return booked && { ...booked, date: undefined };
      },
      // Early setup goes with the start time.
      "meeting-room": (summary) => {
        const booked = meetingRoomSelectionLink.fromStored(summary);
        return (
          booked && {
            ...booked,
            startDateTime: undefined,
            earlySetup: undefined,
          }
        );
      },
      table: ({ seats }) =>
        seats === undefined ? undefined : { kind: "table" as const, seats },
      office: (summary) => {
        const booked = officeSelectionLink.fromStored(summary);
        return booked && { ...booked, startsOn: undefined };
      },
    })
  );
};

/**
 * The reservation page a "reserve again" link opens: a failed, cancelled, or
 * expired payment retries its booked selection; otherwise the link repeats
 * the reservation's options.
 */
const getReserveAgainPath = (
  status: CheckoutStatusViewModel,
  locale: Locale,
  {
    offersRetry,
    repeatSelection,
  }: {
    readonly offersRetry: boolean;
    readonly repeatSelection: ReservationSelection | undefined;
  }
) => {
  if (status.status === "not_found") return getCoworkReservationPath(locale);
  const selection = offersRetry ? status.retrySelection : repeatSelection;
  return selection
    ? getSelectionPath(locale, selection)
    : getReservationStartPath(locale, status.kind);
};

const getReserveAgainLabel = (
  retriesPayment: boolean,
  repeatsReservation: boolean,
  locale: Locale
) => {
  if (retriesPayment) return m.checkoutStatusTryAgain({}, { locale });
  return repeatsReservation
    ? m.checkoutStatusBookAgain({}, { locale })
    : m.checkoutStatusReserveAgain({}, { locale });
};

const getSupportContactHref = (
  status: CheckoutReservationStatusViewModel,
  locale: Locale,
  summaryPresentation: CheckoutStatusSummaryPresentation | undefined,
  topic: NonNullable<
    (typeof checkoutStatusTraits)[CheckoutStatusKind]["supportTopic"]
  >
) =>
  getContactPageHref(locale, {
    ...status.supportContactPrefill,
    message: getSupportContactMessage(
      status,
      locale,
      summaryPresentation,
      topic
    ),
  });

type CheckoutStatusPresentation = NonNullable<
  CheckoutStatusPageProps["presentation"]
>;

type CheckoutReservationStatusViewModel = Exclude<
  CheckoutStatusViewModel,
  { readonly status: "not_found" }
>;

const getReservationAccessHref = (
  status: CheckoutStatusViewModel,
  locale: Locale,
  reviewSandbox: boolean | undefined
) =>
  status.status === "fulfilled" && !reviewSandbox
    ? `/${locale}${reservationAccessPath}/${encodeURIComponent(status.orderId)}`
    : undefined;

const statusControls = { calendar: ReservationCalendarDownload };
export type StatusControlBindings = typeof statusControls;

type PaymentWindowCopy = CheckoutStatusCopy & {
  /** The transfer wait takes over the heading after the customer marks it sent. */
  readonly declineNotice?: string;
};

const paymentWindowCopy = (
  copy: CheckoutStatusCopy,
  methods: ReturnType<typeof livePaymentMethods>,
  declined: boolean,
  locale: Locale
): PaymentWindowCopy => {
  if (!methods) return copy;
  if (!declined) {
    return {
      ...copy,
      title: m.checkoutQrWaiting({}, { locale }),
      lead: m.checkoutQrWaitingLead({}, { locale }),
    };
  }
  const deadline =
    methods.qrPayment?.deadline ??
    formatInstantDateTime({
      instant: methods.deadline,
      locale,
      timeZone: workspaceSiteConstants.location.timeZone,
    });
  const message = methods.qrPayment
    ? m.checkoutStatusCardDeclinedQrIssuedLead
    : m.checkoutStatusCardDeclinedQrAvailableLead;
  const lead = message({ deadline }, { locale });
  return { ...copy, lead, declineNotice: `${copy.title} ${lead}` };
};

export function CheckoutStatusPage({
  addInvitees,
  locale,
  paymentMethods,
  presentation = "page",
  resendInvitation,
  status,
  withdrawal,
}: CheckoutStatusPageProps) {
  const withdrawn =
    status.status !== "not_found" && withdrawal?.status === "withdrawn"
      ? withdrawal
      : undefined;
  const statusCopy = getCheckoutStatusCopy(status, locale);
  const isCardDeclined = !withdrawn && hasPendingCardDecline(status);
  const canSwitchPayment = withdrawn
    ? undefined
    : livePaymentMethods(
        paymentMethods,
        status.status,
        presentation,
        isCardDeclined
      );
  const copy: PaymentWindowCopy = withdrawn
    ? {
        ...statusCopy,
        title: m.checkoutStatusWithdrawnTitle({}, { locale }),
        lead: m.checkoutStatusWithdrawnLead(
          { amount: formatMoney(withdrawn.refundAmount, locale) },
          { locale }
        ),
        tone: "unknown",
        Icon: Undo2,
      }
    : paymentWindowCopy(statusCopy, canSwitchPayment, isCardDeclined, locale);
  const showReservationDetails = status.status !== "not_found";
  const withdrawalOffered =
    showReservationDetails && withdrawal?.status === "offered";
  const reservationPeople = status.status !== "not_found" &&
    (status.kind === "office" || status.kind === "table") &&
    status.people && (
      <>
        <OfficeStatusPeopleList
          changeHref={
            status.kind === "office"
              ? getPeopleChangeContactHref(status, locale)
              : undefined
          }
          contact={status.supportContactPrefill}
          locale={locale}
          orderId={status.orderId}
          people={{
            contactAttends: status.people.contactAttends,
            invitees: status.people.invitees.map(
              ({ id, email, resendAvailableAt }) => ({
                id,
                email,
                resendAvailableAt: withdrawn
                  ? undefined
                  : resendAvailableAt?.toString(),
              })
            ),
          }}
          resendInvitation={
            !withdrawn && status.people.resendable
              ? resendInvitation
              : undefined
          }
        />
        {!withdrawn && status.kind === "table" && status.people.resendable && (
          <>
            <p className="mt-3 text-sm font-normal leading-6 text-navy-blue/64">
              {m.checkoutStatusTableInviteeRemovalNote({}, { locale })}
            </p>
            {addInvitees && (
              <CheckoutStatusAddInviteeForm
                addInvitees={addInvitees}
                canAdd={status.inviteeAdditionEndsAt !== undefined}
                locale={locale}
                orderId={status.orderId}
              />
            )}
          </>
        )}
      </>
    );
  const summaryPresentation = getSummaryPresentation(
    status,
    locale,
    reservationPeople || undefined
  );
  const statusSupport =
    !withdrawn && getOrderAccessUpdate(status)
      ? "fulfillment_failed"
      : checkoutStatusTraits[status.status].supportTopic;
  const supportTopic =
    isCardDeclined || canSwitchPayment?.qrPayment
      ? "payment_pending"
      : statusSupport;
  const supportContactHref =
    supportTopic && status.status !== "not_found"
      ? getSupportContactHref(status, locale, summaryPresentation, supportTopic)
      : undefined;
  // The QR wait reveals its own link. Once the payment window closes, keep
  // the same prefill available even before the next status response arrives.
  const showSupport =
    !!supportContactHref &&
    !canSwitchPayment?.qrPayment &&
    (!canSwitchPayment || !!statusSupport);
  const supportButton = supportContactHref && (
    <Button asChild size="lg" fullWidth className="mt-6">
      <Link
        href={supportContactHref}
        id="checkout-status-support-contact"
        prefetch={false}
      >
        {m.checkoutStatusFulfillmentFailedContactButton({}, { locale })}
      </Link>
    </Button>
  );
  const offersRetry =
    checkoutStatusTraits[status.status].offersReservationRetry;
  const repeatSelection = getRepeatSelection(status);
  const reserveAgainPath = getReserveAgainPath(status, locale, {
    offersRetry,
    repeatSelection,
  });
  const offersNewReservation =
    checkoutStatusTraits[status.status].offersNewReservation;
  const reviewSandbox = status.status !== "not_found" && status.reviewSandbox;
  const paymentPageReopenable =
    status.status !== "not_found" && status.paymentPageReopenable;
  const paymentRetryClosed =
    status.status !== "not_found" && !!status.paymentRetryUnavailable;

  const headlineFor = (message: CheckoutStatusCopy, withSupport: boolean) => (
    <CheckoutStatusHeadline
      copy={message}
      locale={locale}
      reviewSandbox={!!reviewSandbox}
      showSupportButton={withSupport}
    />
  );
  const headline = headlineFor(copy, showSupport);
  return (
    <CheckoutStatusFrame
      activeStepKey={isCardDeclined ? "pay" : "complete"}
      locale={locale}
      presentation={presentation}
      reserveAgainPath={offersNewReservation ? reserveAgainPath : undefined}
    >
      {{
        summary: (
          <>
            <CheckoutStatusAnnouncement locale={locale} title={copy.title} />
            {canSwitchPayment && status.status !== "not_found" ? (
              <CheckoutStatusPaymentMethods
                cardAvailable={
                  !isCardDeclined && canSwitchPayment.cardAvailable
                }
                continuePaymentAction={canSwitchPayment.continuePaymentAction}
                expiredHeadline={
                  isCardDeclined ? (
                    <>
                      {headlineFor(statusCopy, true)}
                      {!showSupport && supportButton}
                    </>
                  ) : undefined
                }
                expiresAt={canSwitchPayment.expiresAt}
                headline={headline}
                locale={locale}
                orderId={status.orderId}
                qrWait={
                  canSwitchPayment.qrPayment && supportContactHref
                    ? {
                        declineNotice: copy.declineNotice,
                        payment: canSwitchPayment.qrPayment,
                        supportHref: supportContactHref,
                      }
                    : undefined
                }
              />
            ) : (
              headline
            )}

            {showSupport && supportButton}

            {showReservationDetails && (
              <CheckoutStatusReservationDetails
                isCardDeclined={isCardDeclined}
                locale={locale}
                reservationPeople={
                  summaryPresentation
                    ? undefined
                    : reservationPeople || undefined
                }
                status={status}
                summaryPresentation={summaryPresentation}
                withdrawalOffered={withdrawalOffered}
              />
            )}
          </>
        ),
        calendar: !withdrawn &&
          (status.status === "fulfilled" ||
            status.status === "paid_delivery_delayed") &&
          status.summary &&
          !reviewSandbox &&
          summaryPresentation?.reservationTitle && (
            <statusControls.calendar
              event={{
                uid: status.orderId,
                title: summaryPresentation.reservationTitle,
                start: status.summary.reservedFrom.toString(),
                end: status.summary.reservedUntil.toString(),
              }}
              label={m.checkoutStatusAddToCalendar({}, { locale })}
            />
          ),
        actions: (
          <>
            {/* Phone: the withdrawal link sits centred right above the actions. */}
            {withdrawalOffered && (
              <ReservationWithdrawalLink
                className="mt-3 -mb-5 block w-full text-center underline sm:hidden"
                locale={locale}
                orderId={status.orderId}
                reference={status.orderId}
              />
            )}
            <CheckoutStatusActions
              locale={locale}
              offersNewReservation={offersNewReservation}
              presentation={presentation}
              reservationAccessHref={
                withdrawn
                  ? undefined
                  : getReservationAccessHref(status, locale, reviewSandbox)
              }
              reserveAgainLabel={getReserveAgainLabel(
                offersRetry && !paymentRetryClosed,
                !!(paymentRetryClosed
                  ? status.retrySelection
                  : repeatSelection),
                locale
              )}
              reserveAgainPath={reserveAgainPath}
              reopensPaymentPageFor={
                !canSwitchPayment &&
                !isCardDeclined &&
                checkoutStatusTraits[status.status]
                  .offersPaymentPageReopening &&
                paymentPageReopenable
                  ? status.orderId
                  : undefined
              }
              retriesPaymentFor={
                checkoutStatusTraits[status.status].offersPaymentRetryInPlace &&
                !paymentRetryClosed
                  ? status.orderId
                  : undefined
              }
            />
          </>
        ),
      }}
    </CheckoutStatusFrame>
  );
}

/**
 * Wraps the status card in the checkout steps on a page, or shows the bare
 * card in a modal. On a page, the completed order step links to the next
 * reservation when the status offers one.
 */
function CheckoutStatusFrame({
  activeStepKey,
  children,
  locale,
  presentation,
  reserveAgainPath,
}: {
  readonly activeStepKey: "pay" | "complete";
  readonly children: Record<
    "summary" | keyof StatusControlBindings | "actions",
    ReactNode
  >;
  readonly locale: Locale;
  readonly presentation: CheckoutStatusPresentation;
  readonly reserveAgainPath: string | undefined;
}) {
  const content = (
    <div
      className={
        presentation === "modal"
          ? "bg-white p-6 text-navy-blue sm:p-10"
          : "rounded-hero border border-white/55 bg-white/94 p-6 text-navy-blue shadow-panel-lg backdrop-blur-sm sm:p-10"
      }
    >
      {Object.entries(children).map(([slot, content]) => (
        <Fragment key={slot}>{content}</Fragment>
      ))}
    </div>
  );

  return presentation === "modal" ? (
    content
  ) : (
    <CheckoutFlowLayout
      activeStepKey={activeStepKey}
      locale={locale}
      stepLinks={
        reserveAgainPath === undefined
          ? undefined
          : { chooseSpace: { href: reserveAgainPath, navigation: "document" } }
      }
    >
      {content}
    </CheckoutFlowLayout>
  );
}

function CheckoutStatusReservationDetails({
  isCardDeclined,
  locale,
  reservationPeople,
  status,
  summaryPresentation,
  withdrawalOffered,
}: {
  readonly isCardDeclined: boolean;
  readonly locale: Locale;
  readonly reservationPeople?: ReactNode;
  readonly status: CheckoutReservationStatusViewModel;
  readonly summaryPresentation: CheckoutStatusSummaryPresentation | undefined;
  readonly withdrawalOffered: boolean;
}) {
  const summaryRows = summaryPresentation?.rows ?? [];
  const rows = reservationPeople
    ? [
        {
          label: m.checkoutStatusPeopleLabel({}, { locale }),
          value: reservationPeople,
        },
      ]
    : summaryRows;

  return (
    <>
      <div className="mt-10 rounded-card-lg border border-navy-blue/10 bg-linear-to-br from-white to-aquamarine-green/8 p-5 sm:p-6">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <h2 className="min-w-0 hyphens-auto wrap-break-word text-xl text-navy-blue">
            {m.checkoutStatusSummaryTitle({}, { locale })}
          </h2>
          {withdrawalOffered && (
            <ReservationWithdrawalLink
              className="underline max-sm:hidden"
              locale={locale}
              orderId={status.orderId}
              reference={status.orderId}
            />
          )}
        </div>

        <dl className="mt-5 grid gap-3">
          <div className="grid gap-1 rounded-2xl border border-navy-blue/8 bg-white/80 px-4 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
            <dt className="text-xs font-semibold uppercase tracking-[0.14em] text-navy-blue/52">
              {m.checkoutStatusOrderIdLabel({}, { locale })}
            </dt>
            <dd className="break-all font-mono text-sm font-semibold text-navy-blue">
              {status.orderId}
            </dd>
          </div>
          {status.table && (
            <div className="grid gap-1 rounded-2xl border border-navy-blue/8 bg-white/80 px-4 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
              <dt className="text-xs font-semibold uppercase tracking-[0.14em] text-navy-blue/52">
                {
                  {
                    assigned:
                      status.kind === "table"
                        ? m.reservationAssignedTableLabel({}, { locale })
                        : m.checkoutEmailTableNumberLabel({}, { locale }),
                    shared: m.checkoutEmailTablesLabel({}, { locale }),
                  }[status.table.mode]
                }
              </dt>
              <dd className="text-base font-semibold text-navy-blue">
                {status.table.name}
              </dd>
            </div>
          )}
          {rows.map((row) => (
            <div
              key={row.label}
              className="grid gap-1 rounded-2xl border border-navy-blue/8 bg-white/80 px-4 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4"
            >
              <dt className="text-xs font-semibold uppercase tracking-[0.14em] text-navy-blue/52">
                {row.label}
              </dt>
              <dd className="text-base font-semibold text-navy-blue">
                {row.value}
              </dd>
            </div>
          ))}
        </dl>

        {summaryRows.length === 0 &&
          !isCardDeclined &&
          checkoutStatusTraits[status.status].promisesEmail && (
            <p className="mt-4 rounded-2xl border border-burned-orange/16 bg-burned-orange/8 px-4 py-3 text-sm leading-6 text-burned-orange-ink">
              {m.checkoutStatusMissingSummary({}, { locale })}
            </p>
          )}
      </div>

      {status.tableMap && (
        <div className="mt-8 rounded-card-lg border border-navy-blue/10 bg-white/88 p-5 sm:p-6">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h2 className="text-xl text-navy-blue">
                {m.checkoutStatusTableMapTitle({}, { locale })}
              </h2>
              <p className="mt-2 text-sm leading-6 text-navy-blue/64">
                {m.checkoutStatusTableMapLead({}, { locale })}
              </p>
            </div>
            {status.tableMap.roomName && (
              <p className="rounded-full border border-navy-blue/10 bg-navy-blue/5 px-3 py-1 text-xs font-semibold uppercase tracking-[0.14em] text-navy-blue/60">
                {m.checkoutStatusTableMapRoomLabel({}, { locale })}:{" "}
                {status.tableMap.roomName}
              </p>
            )}
          </div>

          <div className="mt-5 overflow-hidden rounded-field border border-navy-blue/8 bg-linear-to-br from-aquamarine-green/8 to-white p-3 [&>svg]:h-[min(58vh,--spacing(112))] [&>svg]:min-h-72 [&>svg]:w-full [&_text]:font-bold">
            <WorkspaceTableMapView
              ariaLabel={m.checkoutStatusTableMapTitle({}, { locale })}
              tableMap={status.tableMap}
            />
          </div>
        </div>
      )}
    </>
  );
}

const checkoutStatusActionsClassName = "mt-8 flex flex-col gap-3 sm:flex-row";

/**
 * A page offers a new reservation and the way home; a fulfilled reservation
 * also links to its access, softly navigating inside a modal. An order still
 * awaiting its payment first offers its payment page again, in a modal too.
 * On a page, an order whose payment ended unpaid offers paying it again in
 * place of the new reservation, which stays its fallback.
 */
function CheckoutStatusActions({
  locale,
  offersNewReservation,
  presentation,
  reopensPaymentPageFor,
  reservationAccessHref,
  reserveAgainLabel,
  reserveAgainPath,
  retriesPaymentFor,
}: {
  readonly locale: Locale;
  readonly offersNewReservation: boolean;
  readonly presentation: CheckoutStatusPresentation;
  /** The order whose payment page the status offers again, if any. */
  readonly reopensPaymentPageFor: WorkspaceReservationId | undefined;
  readonly reservationAccessHref: string | undefined;
  readonly reserveAgainLabel: string;
  readonly reserveAgainPath: string;
  /** The order whose payment the status offers to try again, if any. */
  readonly retriesPaymentFor: WorkspaceReservationId | undefined;
}) {
  const showPageActions = presentation === "page";
  const retriesPayment =
    showPageActions && offersNewReservation && retriesPaymentFor !== undefined;
  const reserveAgain = (
    <Button asChild size="lg" variant="secondary">
      <a href={reserveAgainPath} id="checkout-status-reserve-again">
        {reserveAgainLabel}
      </a>
    </Button>
  );
  if (!showPageActions && !reservationAccessHref && !reopensPaymentPageFor) {
    return null;
  }

  const actions = (
    <>
      {showPageActions && (
        <>
          {offersNewReservation && !retriesPayment && reserveAgain}
          <Button asChild variant="secondary" size="lg">
            <Link href={`/${locale}`} prefetch={false}>
              {m.checkoutStatusBackHome({}, { locale })}
            </Link>
          </Button>
        </>
      )}
      {reservationAccessHref && (
        <ReservationAccessButton
          href={reservationAccessHref}
          id="checkout-status-access"
          layout={showPageActions ? "status-end" : "status"}
          locale={locale}
          navigation={presentation === "modal" ? "client" : "document"}
        />
      )}
    </>
  );

  if (reopensPaymentPageFor) {
    return (
      <CheckoutStatusPaymentPageReopening
        className={checkoutStatusActionsClassName}
        locale={locale}
        orderId={reopensPaymentPageFor}
      >
        {actions}
      </CheckoutStatusPaymentPageReopening>
    );
  }
  if (retriesPayment) {
    return (
      <CheckoutStatusPaymentRetry
        className={checkoutStatusActionsClassName}
        fallback={reserveAgain}
        locale={locale}
        orderId={retriesPaymentFor}
      >
        {actions}
      </CheckoutStatusPaymentRetry>
    );
  }
  return <div className={checkoutStatusActionsClassName}>{actions}</div>;
}
