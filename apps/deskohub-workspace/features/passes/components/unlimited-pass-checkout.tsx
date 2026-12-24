"use client";

import { defaultReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getAccountSignInPath } from "@/features/account/routes";
import {
  CheckoutFlowLayout,
  CheckoutSteps,
} from "@/features/checkout/components/checkout-flow-layout";
import { getWorkspaceProductMonitorTitle } from "@/features/checkout/product-catalog.i18n";
import { type Locale, m } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { formatCount } from "@/shared/utils/number";
import { type PlainDate, plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedPassDays } from "../pass-offer";
import { formatPassDate, getPassTierName } from "../pass-offer.i18n";
import type {
  PassPurchaseBuyer,
  passPurchaseDetailsSchema,
} from "../pass-purchase-details";
import { withPassCheckoutHandoff } from "../routes";
import type { UnlimitedPassSelection } from "../unlimited-pass";
import {
  getUnlimitedCheckoutPredecessors,
  getUnlimitedPassChoosePath,
  getUnlimitedPassDetailsPath,
  getUnlimitedPassPayPath,
  type UnlimitedCheckoutHandoff,
  type UnlimitedPassAvailabilityData,
  type UnlimitedPassOptions,
  type UnlimitedPassOrderLink,
  unlimitedCheckoutPredecessorLimit,
} from "../unlimited-pass-checkout";
import {
  PassPurchasePay,
  type PassPurchasePaymentActions,
  type PassPurchasePayState,
} from "./pass-purchase-pay";
import {
  type UnlimitedPassAvailability,
  UnlimitedPassChoose,
} from "./unlimited-pass-choose";
import { UnlimitedPassDetails } from "./unlimited-pass-details";

type DetailsSchema = ReturnType<typeof passPurchaseDetailsSchema>;
type SubmittedOrder = Extract<UnlimitedPassOrderLink, { kind: "submitted" }>;
type CheckoutStep =
  | { readonly kind: "choose" }
  | { readonly kind: "details"; readonly selection: UnlimitedPassSelection }
  | {
      readonly kind: "pay";
      readonly orderId: OrderId;
      readonly selection: UnlimitedPassSelection;
      readonly state: PassPurchasePayState;
      readonly retry?: true;
    };
const checkoutStages = {
  choose: "chooseSpace",
  details: "contact",
  pay: "pay",
} as const;

type UnlimitedPassCheckoutProps = PassPurchasePaymentActions & {
  readonly locale: Locale;
  readonly buyer: PassPurchaseBuyer;
  readonly initialOptions: UnlimitedPassOptions;
  readonly initialStartDate?: PlainDate;
  readonly initialDetails?: UnlimitedPassSelection;
  readonly autoRenewAvailable?: boolean;
  readonly initialAutoRenew?: boolean;
  readonly renewsPassId?: OrderId;
  readonly initialBounds: Pick<
    UnlimitedPassAvailabilityData,
    "today" | "lastStartDate"
  >;
  readonly draft?: UnlimitedPassOrderLink & {
    readonly holderEmail?: string | null;
  };
  readonly initialHandoff?: UnlimitedCheckoutHandoff;
  readonly initialPayment?: {
    readonly orderId: OrderId;
    readonly selection: UnlimitedPassSelection;
    readonly state: PassPurchasePayState;
  };
  readonly discountCodeEntryEnabled: boolean;
  readonly getAvailability: (input: {
    locale: Locale;
    startsOn?: PlainDate;
    supersedeOrderIds?: readonly OrderId[];
  }) => Promise<{
    data?: UnlimitedPassAvailabilityData | { status: "unavailable" };
    serverError?: string;
  }>;
  readonly beginCheckout: (input: {
    orderId: OrderId;
    locale: Locale;
    selection: UnlimitedPassSelection;
    renewsPassId?: OrderId;
    autoRenew?: true;
    supersedeOrderId?: OrderId;
    supersedeOrderIds?: readonly OrderId[];
    buyerEmail: string;
    holderEmail?: string;
    handoffToken?: string;
    recipientName?: string;
    buyerProfile?: DetailsSchema["Type"]["buyerProfile"];
  }) => Promise<{
    data?: (
      | (Omit<PassPurchasePayState, "billing"> & { status: "ready" })
      | { status: "signed_out" | "terms_changed" }
      | { status: "purchase_error"; reason: string }
      | { status: "status"; statusPath: string }
      | { status: "handoff_updated"; handoff: UnlimitedCheckoutHandoff }
      | {
          status: "capacity_unavailable" | "draft_voided";
          blockingDates: readonly string[];
          handoff?: UnlimitedCheckoutHandoff;
        }
    ) & { readonly retiredPredecessorOrderIds?: readonly OrderId[] };
    serverError?: string;
  }>;
};

const wideCalendarQuery = "(min-width: 64rem)";
const subscribeCalendarWidth = (onChange: () => void) => {
  const media = window.matchMedia(wideCalendarQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
};
const wideCalendar = () => window.matchMedia(wideCalendarQuery).matches;
const singleMonth = () => false;

export function UnlimitedPassCheckout({
  locale,
  buyer,
  initialOptions,
  initialStartDate,
  initialDetails,
  autoRenewAvailable,
  initialAutoRenew,
  renewsPassId,
  initialBounds,
  draft,
  initialHandoff,
  initialPayment,
  discountCodeEntryEnabled,
  getAvailability,
  beginCheckout,
  payCheckout,
  repriceCheckout,
}: UnlimitedPassCheckoutProps) {
  const fixedStartDate = renewsPassId ? initialStartDate : undefined;
  const [options, setOptions] = useState(initialOptions);
  const [startDate, setStartDate] = useState(initialStartDate);
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const firstVisibleDate =
      initialStartDate !== undefined &&
      Temporal.PlainDate.compare(initialStartDate, initialBounds.today) >= 0 &&
      Temporal.PlainDate.compare(
        initialStartDate,
        initialBounds.lastStartDate
      ) <= 0
        ? initialStartDate
        : initialBounds.today;
    return plainDateStringSchema.make(
      Temporal.PlainDate.from(firstVisibleDate).with({ day: 1 }).toString()
    );
  });
  const [step, setStep] = useState<CheckoutStep>(() => {
    if (initialPayment) {
      return {
        kind: "pay",
        ...initialPayment,
        ...(initialPayment.state.priorPaymentAttemptId && { retry: true }),
      };
    }
    if (initialDetails) return { kind: "details", selection: initialDetails };
    return { kind: "choose" };
  });
  const [paymentRequested, setPaymentRequested] = useState(false);
  const [details, setDetails] = useState<DetailsSchema["Encoded"] | undefined>(
    !renewsPassId && !initialAutoRenew && draft?.holderEmail
      ? {
          holderEmail: draft.holderEmail,
          billing: defaultReservationBillingSelection,
        }
      : undefined
  );
  const [error, setError] = useState<string>();
  const [order, setOrder] = useState<UnlimitedPassOrderLink | undefined>(draft);
  const [handoff, setHandoff] = useState(initialHandoff);
  const [renewalSelected, setRenewalSelected] = useState(
    initialAutoRenew === true
  );
  const canChooseAutoRenew = autoRenewAvailable === true && !handoff;
  const autoRenew = canChooseAutoRenew && renewalSelected;
  const detailRevision = useRef(0);
  useEffect(
    () => () => {
      detailRevision.current += 1;
    },
    []
  );
  const beginPending = useRef(false);
  const [isBeginning, setBeginning] = useState(false);
  const detailsDraft = useRef<() => DetailsSchema["Encoded"]>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const submittedHolder = useRef(
    draft && (draft.kind === "resume" || draft.holderEmail !== undefined)
      ? { email: draft.holderEmail ?? undefined }
      : undefined
  );
  const isWide = useSyncExternalStore(
    subscribeCalendarWidth,
    wideCalendar,
    singleMonth
  );
  const firstMonth = Temporal.PlainDate.from(initialBounds.today).with({
    day: 1,
  });
  const lastMonth = Temporal.PlainDate.from(initialBounds.lastStartDate).with({
    day: 1,
  });
  const numberOfMonths = isWide && !firstMonth.equals(lastMonth) ? 2 : 1;
  const latestFirstVisibleMonth = lastMonth.subtract({
    months: numberOfMonths - 1,
  });
  const displayedMonth =
    Temporal.PlainDate.compare(calendarMonth, latestFirstVisibleMonth) > 0
      ? plainDateStringSchema.make(latestFirstVisibleMonth.toString())
      : calendarMonth;
  const startsOn =
    Temporal.PlainDate.compare(displayedMonth, initialBounds.today) > 0
      ? displayedMonth
      : undefined;
  const predecessorOrderIds = getUnlimitedCheckoutPredecessors(order);
  const availabilityPredecessors = handoff
    ? [...new Set([...handoff.predecessorOrderIds, ...predecessorOrderIds])]
    : predecessorOrderIds;
  const availability = useQuery({
    queryKey: [
      "unlimited-pass-availability",
      locale,
      startsOn,
      availabilityPredecessors,
    ],
    queryFn: async () => {
      const fallback = m.reservationAvailabilityError({}, { locale });
      const result = await getAvailability({
        locale,
        ...(startsOn !== undefined && { startsOn }),
        ...(availabilityPredecessors.length > 0 && {
          supersedeOrderIds: availabilityPredecessors,
        }),
      }).catch(() => ({
        data: undefined,
        serverError: fallback,
      }));
      if (result.data?.status !== "ready")
        throw new Error(result.serverError ?? fallback);
      return result.data;
    },
    enabled: step.kind === "choose",
    retry: false,
  });
  // While refreshing, wait for a new result before moving on from Choose.
  let calendarAvailability: UnlimitedPassAvailability = { status: "loading" };
  if (!availability.isFetching) {
    if (availability.isError) {
      calendarAvailability = {
        status: "unavailable",
        message: availability.error.message,
      };
    } else if (availability.data) {
      calendarAvailability = {
        status: "ready",
        starts: availability.data.starts,
      };
    }
  }

  const focusStep = (next: CheckoutStep, nextError?: string) => {
    detailRevision.current += 1;
    setError(nextError);
    setStep(next);
    requestAnimationFrame(() => heading.current?.focus());
  };

  const choosePath = (
    options: UnlimitedPassOptions,
    date: PlainDate | undefined,
    order: UnlimitedPassOrderLink | undefined,
    token?: string,
    renew = autoRenew
  ) => {
    const path = getUnlimitedPassChoosePath(
      locale,
      options,
      date,
      token ? undefined : order,
      renewsPassId,
      !token && renew
    );
    return token ? withPassCheckoutHandoff(path, token) : path;
  };

  const detailsPath = (
    selection: UnlimitedPassSelection,
    order: UnlimitedPassOrderLink | undefined,
    token?: string,
    renew = autoRenew
  ) => {
    const path = getUnlimitedPassDetailsPath(
      locale,
      selection,
      token ? undefined : order,
      renewsPassId,
      !token && renew
    );
    return token ? withPassCheckoutHandoff(path, token) : path;
  };

  const goToChoose = () => {
    if (beginPending.current) return;
    if (detailsDraft.current) setDetails(detailsDraft.current());
    window.history.replaceState(
      null,
      "",
      choosePath(options, startDate, order, handoff?.token)
    );
    focusStep({ kind: "choose" });
  };

  const updateSelection = (
    nextOptions: UnlimitedPassOptions,
    nextDate?: PlainDate,
    renew = autoRenew
  ) => {
    if (predecessorOrderIds.length > unlimitedCheckoutPredecessorLimit) {
      setError(m.actionFailedUnexpectedly({}, { locale }));
      return;
    }
    const editedOrder = handoff ? order : editOrder(order);
    setOrder(editedOrder);
    setError(undefined);
    setOptions(nextOptions);
    if (renew && details?.holderEmail !== undefined) {
      const { holderEmail: _holderEmail, ...selfPurchaseDetails } = details;
      setDetails(selfPurchaseDetails);
    }
    setRenewalSelected(renew);
    const date = fixedStartDate ?? nextDate;
    setStartDate(date);
    window.history.replaceState(
      null,
      "",
      choosePath(nextOptions, date, editedOrder, handoff?.token, renew)
    );
  };

  const goToDetails = (
    selection: UnlimitedPassSelection,
    order?: UnlimitedPassOrderLink
  ) => {
    window.history.replaceState(
      null,
      "",
      detailsPath(selection, order, handoff?.token)
    );
    focusStep({ kind: "details", selection });
  };

  const submitDetails = async (values: DetailsSchema["Type"]) => {
    if (
      step.kind !== "details" ||
      beginPending.current ||
      (buyer.kind !== "linked" && buyer.kind !== "profile-required")
    )
      return;
    const { selection } = step;
    setError(undefined);
    const { recipientName, ...draftDetails } = values;
    setDetails(draftDetails);
    const enteredHolder =
      renewsPassId || autoRenew
        ? undefined
        : draftDetails.holderEmail?.toLowerCase();
    const holderEmail =
      enteredHolder === buyer.email.toLowerCase() ? undefined : enteredHolder;
    let submission: SubmittedOrder;
    const sameHolder =
      !submittedHolder.current ||
      submittedHolder.current.email?.toLowerCase() === holderEmail;
    if (sameHolder && order?.kind === "submitted") {
      submission = order;
    } else if (sameHolder && order?.kind === "resume") {
      submission = {
        kind: "submitted",
        orderId: order.orderId,
        predecessorOrderIds: [],
      };
    } else {
      if (predecessorOrderIds.length > unlimitedCheckoutPredecessorLimit) {
        setError(m.actionFailedUnexpectedly({}, { locale }));
        return;
      }
      const supersedeOrderId =
        order?.kind === "edit" ? order.supersedeOrderId : order?.orderId;
      const legacyPredecessorOrderIds =
        order?.kind === "edit" || order?.kind === "submitted"
          ? order.legacyPredecessorOrderIds
          : undefined;
      submission = {
        kind: "submitted",
        orderId: orderIdSchema.make(crypto.randomUUID()),
        predecessorOrderIds,
        ...(supersedeOrderId && { supersedeOrderId }),
        ...(legacyPredecessorOrderIds && { legacyPredecessorOrderIds }),
      };
    }
    submittedHolder.current = { email: holderEmail };
    const revision = ++detailRevision.current;
    beginPending.current = true;
    setBeginning(true);
    let activeHandoff = handoff;
    const submissionPath = (order: UnlimitedPassOrderLink) =>
      detailsPath(selection, order, activeHandoff?.token);
    const saveOrder = (order: UnlimitedPassOrderLink) => {
      window.history.replaceState(null, "", submissionPath(order));
      setOrder(order);
    };
    const beginSubmission = async (attempt: SubmittedOrder) => {
      const { supersedeOrderId, legacyPredecessorOrderIds, ...previous } =
        attempt;
      const send = () =>
        beginCheckout({
          orderId: attempt.orderId,
          locale,
          selection,
          ...(renewsPassId && { renewsPassId }),
          ...(autoRenew && !activeHandoff && { autoRenew: true }),
          ...(supersedeOrderId && { supersedeOrderId }),
          ...(attempt.predecessorOrderIds.length > 0 && {
            supersedeOrderIds: attempt.predecessorOrderIds,
            ...(legacyPredecessorOrderIds && { legacyPredecessorOrderIds }),
          }),
          buyerEmail: buyer.email,
          ...(activeHandoff && { handoffToken: activeHandoff.token }),
          ...(holderEmail !== undefined && { holderEmail }),
          ...(holderEmail !== undefined &&
            recipientName !== undefined && {
              recipientName,
            }),
          ...(values.buyerProfile !== undefined && {
            buyerProfile: values.buyerProfile,
          }),
        });
      saveOrder(attempt);
      let result = await send();
      if (
        detailRevision.current === revision &&
        result.data?.status === "handoff_updated"
      ) {
        activeHandoff = result.data.handoff;
        setHandoff(activeHandoff);
        saveOrder(attempt);
        result = await send();
      }
      const retired = result.data?.retiredPredecessorOrderIds;
      if (detailRevision.current === revision && retired?.length) {
        const predecessorOrderIds = attempt.predecessorOrderIds.filter(
          (orderId) => !retired.includes(orderId)
        );
        const unretiredLegacyOrderIds = legacyPredecessorOrderIds?.filter(
          (orderId) => predecessorOrderIds.includes(orderId)
        );
        submission = {
          ...previous,
          predecessorOrderIds,
          ...(supersedeOrderId &&
            !retired.includes(supersedeOrderId) && { supersedeOrderId }),
          ...(unretiredLegacyOrderIds?.length && {
            legacyPredecessorOrderIds: unretiredLegacyOrderIds,
          }),
        };
        saveOrder(submission);
      }
      return result;
    };
    try {
      let result = await beginSubmission(submission);
      if (detailRevision.current !== revision) return;
      if (
        result.data?.status === "purchase_error" &&
        result.data.reason === "draft-changed" &&
        submission.predecessorOrderIds.length <
          unlimitedCheckoutPredecessorLimit
      ) {
        submission = {
          ...submission,
          orderId: orderIdSchema.make(crypto.randomUUID()),
          supersedeOrderId: submission.orderId,
          predecessorOrderIds: [
            submission.orderId,
            ...submission.predecessorOrderIds,
          ],
        };
        result = await beginSubmission(submission);
      }
      if (detailRevision.current !== revision) return;
      const { orderId } = submission;
      if (result.data?.status === "signed_out") {
        window.location.assign(
          getAccountSignInPath(locale, submissionPath(submission))
        );
      } else if (result.data?.status === "status") {
        window.location.assign(result.data.statusPath);
      } else if (result.data?.status === "ready") {
        const hadHandoff = activeHandoff !== undefined;
        activeHandoff = undefined;
        setHandoff(undefined);
        if (submission.predecessorOrderIds.length === 0) {
          saveOrder({ kind: "resume", orderId });
        } else if (hadHandoff) {
          saveOrder(submission);
        }
        setPaymentRequested(false);
        focusStep({
          kind: "pay",
          orderId,
          selection,
          state: {
            ...result.data,
            billing: values.billing,
            ...(holderEmail !== undefined && { holderEmail }),
          },
        });
      } else if (
        result.data?.status === "capacity_unavailable" ||
        result.data?.status === "draft_voided"
      ) {
        const retryHandoff = result.data.handoff;
        setHandoff(retryHandoff);
        const {
          predecessorOrderIds: remaining,
          supersedeOrderId,
          legacyPredecessorOrderIds,
        } = submission;
        let edit: UnlimitedPassOrderLink | undefined;
        if (retryHandoff) {
          edit = { kind: "resume", orderId: retryHandoff.orderId };
        } else if (remaining.length) {
          edit = {
            kind: "edit",
            predecessorOrderIds: remaining,
            ...(supersedeOrderId && { supersedeOrderId }),
            ...(legacyPredecessorOrderIds && { legacyPredecessorOrderIds }),
          };
        }
        setOrder(edit);
        setStartDate(fixedStartDate);
        window.history.replaceState(
          null,
          "",
          choosePath(options, fixedStartDate, edit, retryHandoff?.token)
        );
        if (
          predecessorOrderIds.length === remaining.length &&
          remaining.every((id, index) => id === predecessorOrderIds[index])
        ) {
          void availability.refetch();
        }
        const dates = new Intl.ListFormat(locale).format(
          result.data.blockingDates.map((date) => formatPassDate(date, locale))
        );
        const blockingDatesMessage = renewsPassId
          ? m.unlimitedPassCheckoutRenewalBlockingDates
          : m.unlimitedPassCheckoutBlockingDates;
        const unavailableMessage = renewsPassId
          ? m.unlimitedPassCheckoutNoStarts
          : m.unlimitedPassCheckoutStartUnavailable;
        focusStep(
          { kind: "choose" },
          dates
            ? blockingDatesMessage({ dates }, { locale })
            : unavailableMessage({}, { locale })
        );
      } else {
        setError(
          result.serverError ?? m.actionFailedUnexpectedly({}, { locale })
        );
      }
    } catch {
      if (detailRevision.current === revision) {
        setError(m.actionFailedUnexpectedly({}, { locale }));
      }
    } finally {
      beginPending.current = false;
      setBeginning(false);
    }
  };

  /**
   * Applies the code of a replaced order to its new one. A code it couldn't
   * apply goes to Pay with the reason, for the buyer to try again.
   */
  const carryDiscountCode = async (
    orderId: OrderId,
    { price }: Pick<PassPurchasePayState, "price">,
    code: string
  ): Promise<
    | "signed_out"
    | Partial<
        Pick<
          PassPurchasePayState,
          "price" | "disclosure" | "unappliedDiscountCode"
        >
      >
  > => {
    const repriced = await repriceCheckout({
      locale,
      orderId,
      displayedPriceFingerprint: price.fingerprint,
      submittedCode: code,
    }).catch(() => undefined);
    const notChecked = {
      unappliedDiscountCode: { code, reason: "not-checked" },
    } as const;
    switch (repriced?.data?.status) {
      case "ready":
        return { price: repriced.data.price };
      case "pricing_changed":
        return {
          price: repriced.data.price,
          ...(!repriced.data.price.appliedDiscountCode && notChecked),
        };
      case "terms_changed":
        return { disclosure: repriced.data.disclosure, ...notChecked };
      case "code_unavailable":
        return { unappliedDiscountCode: { code, reason: "unavailable" } };
      case "signed_out":
        return "signed_out";
      default:
        return notChecked;
    }
  };

  const switchToOneTime = async (
    appliedDiscountCode?: string
  ): Promise<string | undefined> => {
    if (
      step.kind !== "pay" ||
      step.retry ||
      beginPending.current ||
      (buyer.kind !== "linked" && buyer.kind !== "profile-required")
    ) {
      return;
    }
    const baseOrder = order ?? {
      kind: "resume" as const,
      orderId: step.orderId,
    };
    const edited = editOrder(baseOrder);
    const nextPredecessorOrderIds = getUnlimitedCheckoutPredecessors(edited);
    if (nextPredecessorOrderIds.length > unlimitedCheckoutPredecessorLimit) {
      return m.actionFailedUnexpectedly({}, { locale });
    }
    const supersedeOrderId =
      edited?.kind === "edit" ? edited.supersedeOrderId : step.orderId;
    const legacyPredecessorOrderIds =
      edited?.kind === "edit" ? edited.legacyPredecessorOrderIds : undefined;
    const submission: SubmittedOrder = {
      kind: "submitted",
      orderId: orderIdSchema.make(crypto.randomUUID()),
      predecessorOrderIds: nextPredecessorOrderIds,
      ...(supersedeOrderId && { supersedeOrderId }),
      ...(legacyPredecessorOrderIds && { legacyPredecessorOrderIds }),
    };
    const revision = ++detailRevision.current;
    beginPending.current = true;
    setBeginning(true);
    const { selection, state: payState } = step;
    try {
      const result = await beginCheckout({
        orderId: submission.orderId,
        locale,
        selection,
        ...(renewsPassId && { renewsPassId }),
        ...(supersedeOrderId && { supersedeOrderId }),
        ...(submission.predecessorOrderIds.length > 0 && {
          supersedeOrderIds: submission.predecessorOrderIds,
          ...(legacyPredecessorOrderIds && { legacyPredecessorOrderIds }),
        }),
        buyerEmail: buyer.email,
        ...(payState.holderEmail !== undefined && {
          holderEmail: payState.holderEmail,
        }),
      });
      if (detailRevision.current !== revision) return;
      const retired = result.data?.retiredPredecessorOrderIds;
      const remainingPredecessors = retired?.length
        ? submission.predecessorOrderIds.filter((id) => !retired.includes(id))
        : submission.predecessorOrderIds;
      const unretiredLegacyOrderIds = legacyPredecessorOrderIds?.filter((id) =>
        remainingPredecessors.includes(id)
      );
      const nextSubmitted: SubmittedOrder = {
        kind: "submitted",
        orderId: submission.orderId,
        predecessorOrderIds: remainingPredecessors,
        ...(supersedeOrderId &&
          !retired?.includes(supersedeOrderId) && { supersedeOrderId }),
        ...(unretiredLegacyOrderIds?.length && {
          legacyPredecessorOrderIds: unretiredLegacyOrderIds,
        }),
      };
      if (result.data?.status === "signed_out") {
        window.location.assign(
          getAccountSignInPath(
            locale,
            detailsPath(selection, nextSubmitted, undefined, false)
          )
        );
        return;
      }
      if (result.data?.status === "status") {
        window.location.assign(result.data.statusPath);
        return;
      }
      if (result.data?.status === "ready") {
        const savedOrder: UnlimitedPassOrderLink =
          remainingPredecessors.length === 0
            ? { kind: "resume", orderId: submission.orderId }
            : nextSubmitted;
        const savedPath = detailsPath(selection, savedOrder, undefined, false);
        const carried = appliedDiscountCode
          ? await carryDiscountCode(
              submission.orderId,
              result.data,
              appliedDiscountCode
            )
          : undefined;
        if (detailRevision.current !== revision) return;
        if (carried === "signed_out") {
          window.history.replaceState(null, "", savedPath);
          window.location.assign(getAccountSignInPath(locale, savedPath));
          return;
        }
        setRenewalSelected(false);
        setDetails((current) => ({ ...current, billing: payState.billing }));
        setOrder(savedOrder);
        window.history.replaceState(null, "", savedPath);
        setPaymentRequested(false);
        focusStep({
          kind: "pay",
          orderId: submission.orderId,
          selection,
          state: {
            ...result.data,
            ...carried,
            billing: payState.billing,
            ...(payState.holderEmail !== undefined && {
              holderEmail: payState.holderEmail,
            }),
          },
        });
        return;
      }
      if (
        result.data?.status === "capacity_unavailable" ||
        result.data?.status === "draft_voided"
      ) {
        const retryHandoff = result.data.handoff;
        setHandoff(retryHandoff);
        let edit: UnlimitedPassOrderLink | undefined;
        if (retryHandoff) {
          edit = { kind: "resume", orderId: retryHandoff.orderId };
        } else if (remainingPredecessors.length) {
          edit = {
            kind: "edit",
            predecessorOrderIds: remainingPredecessors,
            ...(nextSubmitted.supersedeOrderId && {
              supersedeOrderId: nextSubmitted.supersedeOrderId,
            }),
            ...(nextSubmitted.legacyPredecessorOrderIds && {
              legacyPredecessorOrderIds:
                nextSubmitted.legacyPredecessorOrderIds,
            }),
          };
        }
        setRenewalSelected(false);
        setOrder(edit);
        setStartDate(fixedStartDate);
        window.history.replaceState(
          null,
          "",
          choosePath(options, fixedStartDate, edit, retryHandoff?.token, false)
        );
        const dates = new Intl.ListFormat(locale).format(
          result.data.blockingDates.map((date) => formatPassDate(date, locale))
        );
        const blockingDatesMessage = renewsPassId
          ? m.unlimitedPassCheckoutRenewalBlockingDates
          : m.unlimitedPassCheckoutBlockingDates;
        const unavailableMessage = renewsPassId
          ? m.unlimitedPassCheckoutNoStarts
          : m.unlimitedPassCheckoutStartUnavailable;
        focusStep(
          { kind: "choose" },
          dates
            ? blockingDatesMessage({ dates }, { locale })
            : unavailableMessage({}, { locale })
        );
        return;
      }
      return result.serverError ?? m.actionFailedUnexpectedly({}, { locale });
    } catch {
      if (detailRevision.current === revision) {
        return m.actionFailedUnexpectedly({}, { locale });
      }
    } finally {
      beginPending.current = false;
      setBeginning(false);
    }
  };

  const stage = checkoutStages[step.kind];
  const days = formatCount(unlimitedPassDays, locale);
  return (
    <CheckoutFlowLayout
      activeStepKey={stage}
      locale={locale}
      steps={
        <CheckoutSteps
          activeStepKey={stage}
          label={m.unlimitedPassCheckoutSteps({}, { locale })}
          labels={{
            chooseSpace: m.unlimitedPassCheckoutChoose({}, { locale }),
            contact: m.unlimitedPassCheckoutHolder({}, { locale }),
          }}
          locale={locale}
          stepLinks={{
            ...(step.kind === "details" &&
              !isBeginning && {
                chooseSpace: { onSelect: () => goToChoose() },
              }),
            ...(step.kind === "pay" &&
              !step.retry &&
              !paymentRequested && {
                contact: {
                  onSelect: () => goToDetails(step.selection, order),
                },
              }),
          }}
        />
      }
    >
      {step.kind !== "pay" && (
        <h1
          ref={heading}
          tabIndex={-1}
          className="text-4xl leading-tight text-balance sm:text-5xl"
        >
          {m.unlimitedPassCheckoutTitle({}, { locale })}
        </h1>
      )}
      {step.kind === "choose" && (
        <>
          <p role="alert" className="empty:sr-only text-sm font-semibold">
            {error}
          </p>
          <UnlimitedPassChoose
            locale={locale}
            today={availability.data?.today ?? initialBounds.today}
            lastStartDate={initialBounds.lastStartDate}
            calendarMonth={displayedMonth}
            numberOfMonths={numberOfMonths}
            options={options}
            startDate={startDate}
            fixedStartDate={fixedStartDate}
            availability={calendarAvailability}
            autoRenew={autoRenew}
            onAutoRenewChange={
              canChooseAutoRenew
                ? (renew) => updateSelection(options, startDate, renew)
                : undefined
            }
            onOptionsChange={updateSelection}
            onMonthChange={setCalendarMonth}
            onStartDateChange={(next) => updateSelection(options, next)}
            onRetry={() => void availability.refetch()}
            onContinue={(selection) => goToDetails(selection, order)}
          />
        </>
      )}
      {step.kind === "details" && (
        <UnlimitedPassDetails
          buyer={buyer}
          locale={locale}
          selection={step.selection}
          initialValues={details}
          draftRef={detailsDraft}
          order={order}
          renewsPassId={renewsPassId}
          autoRenew={autoRenew}
          error={error}
          onChangeSelection={goToChoose}
          onSubmit={submitDetails}
        />
      )}
      {step.kind === "pay" && (
        <PassPurchasePay
          key={step.orderId}
          locale={locale}
          orderId={step.orderId}
          state={step.state}
          product="unlimited"
          orderLabel={m.unlimitedPassCheckoutOrderLabel(
            { tier: getPassTierName(step.selection.tier, locale) },
            { locale }
          )}
          orderDetail={getOrderDetail(step.selection, locale, days)}
          returnExpiredQuoteToStatus={step.retry === true}
          repriceCheckout={repriceCheckout}
          payCheckout={payCheckout}
          discountCodeEntryEnabled={discountCodeEntryEnabled && !step.retry}
          signInPath={getAccountSignInPath(
            locale,
            step.retry
              ? getUnlimitedPassPayPath(locale, step.orderId)
              : detailsPath(step.selection, order)
          )}
          headingRef={heading}
          onRequestPayment={() => setPaymentRequested(true)}
          {...(!step.retry &&
            !paymentRequested &&
            (buyer.kind === "linked" || buyer.kind === "profile-required") && {
              onSwitchToOneTime: switchToOneTime,
            })}
          onExpire={() => {
            const editedOrder =
              predecessorOrderIds.length > unlimitedCheckoutPredecessorLimit
                ? order
                : editOrder(order);
            setOrder(editedOrder);
            setDetails({ ...details, billing: step.state.billing });
            goToDetails(step.selection, editedOrder);
          }}
        />
      )}
    </CheckoutFlowLayout>
  );
}

function getOrderDetail(
  selection: UnlimitedPassSelection,
  locale: Locale,
  days: string
) {
  if (selection.tier === "reserved-desk-workstation") {
    return getWorkspaceProductMonitorTitle(selection.monitorOption, locale);
  }
  if (selection.tier === "open-space" && selection.coffee) {
    return m.unlimitedPassCheckoutCoffee({ days }, { locale });
  }
}

function editOrder(
  order?: UnlimitedPassOrderLink
): UnlimitedPassOrderLink | undefined {
  if (!order || order.kind === "edit" || order.kind === "replace") return order;
  const legacyPredecessorOrderIds =
    order.kind === "submitted" ? order.legacyPredecessorOrderIds : undefined;
  return {
    kind: "edit",
    predecessorOrderIds: getUnlimitedCheckoutPredecessors(order),
    supersedeOrderId: order.orderId,
    ...(legacyPredecessorOrderIds && { legacyPredecessorOrderIds }),
  };
}
