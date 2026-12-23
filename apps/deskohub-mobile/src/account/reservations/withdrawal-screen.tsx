import type {
  CustomerReservationOrderId,
  CustomerWithdrawalQuote,
  CustomerWithdrawalReceipt,
  CustomerWithdrawalRefusedReason,
} from "@deskohub/workspace-customer-api";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { useRouter } from "expo-router";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import CircleCheck from "lucide-react-native/icons/circle-check";
import { type ReactNode, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { reservationsHref } from "../../booking/booking-routes";
import {
  type CustomerViewError,
  isRetryableViewError,
} from "../../customer-api/customer-view-error";
import { sharedViewErrorMessage } from "../../customer-api/customer-view-error-message";
import type { AppLocale } from "../../i18n/app-locale";
import { formatInstant, parseInstant } from "../../i18n/date-time-format";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { formatMoney, formatMoneyReduction } from "../../i18n/money-format";
import { ActionFooter } from "../../ui/action-footer";
import { ErrorState } from "../../ui/async-states";
import { Card } from "../../ui/card";
import { Button, TextField } from "../../ui/controls";
import { emailWithBreak } from "../../ui/email-with-break";
import { EmptyState } from "../../ui/empty-state";
import { Icon } from "../../ui/icon";
import { Notice } from "../../ui/notice";
import { ScrollScreen } from "../../ui/scroll-screen";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { Text } from "../../ui/text";
import { color, radius, space, touchTarget } from "../../ui/tokens";
import { useOpenWithdrawal } from "./withdrawal-cut-off";
import { useWithdrawalEmail } from "./withdrawal-email";
import {
  WithdrawalConfirmationFailure,
  type WithdrawalNameField,
  WithdrawalScreenState,
  type WithdrawalStatementQuote,
  withdrawAtom,
  withdrawalQuoteAtom,
  withdrawalQuoteKey,
  withdrawalScreenState,
  withdrawalSubmission,
} from "./withdrawal-screen-state";

/**
 * The online withdrawal's confirm step: the statement, then its receipt in
 * place, or why the order can't be withdrawn from online.
 */
export function WithdrawalScreen({
  orderId,
}: {
  readonly orderId: CustomerReservationOrderId;
}) {
  // The order's id is the Workspace's reservation number, as the site shows it.
  const reference: string = orderId;
  const locale = useAppLocale();
  const quoteAtom = withdrawalQuoteAtom(withdrawalQuoteKey(orderId, locale));
  const quote = useAtomValue(quoteAtom);
  const refreshQuote = useAtomRefresh(quoteAtom);
  const [submission, withdraw] = useAtom(withdrawAtom(orderId));
  const [statementQuote, setStatementQuote] =
    useState<WithdrawalStatementQuote>();
  // The name comes from the account; an input stands in only when it has none.
  const [typedName, setTypedName] = useState("");
  const [nameAttempted, setNameAttempted] = useState(false);
  const state = withdrawalScreenState({
    quote,
    statementQuote:
      statementQuote?.quote.contractId === orderId ? statementQuote : undefined,
    submission,
    typedName,
    nameAttempted,
  });

  useOpenWithdrawal(orderId, locale, state);

  return WithdrawalScreenState.$match(state, {
    Loading: () => <WithdrawalLoading />,
    QuoteFailed: ({ error }) => (
      <WithdrawalUnavailable
        error={error}
        retrying={quote.waiting}
        onRetry={refreshQuote}
      />
    ),
    Refused: ({ reason }) => <WithdrawalRefused reason={reason} />,
    NotReceived: ({ reason }) => (
      <WithdrawalRefused reason={reason} notReceived />
    ),
    Recorded: ({ quote }) => (
      <WithdrawalReceived quote={quote} reference={reference} />
    ),
    Received: ({ quote, receipt }) => (
      <WithdrawalReceived
        quote={quote}
        receipt={receipt}
        reference={reference}
      />
    ),
    Statement: ({
      quote,
      refundChanged,
      nameRequired,
      name,
      pending,
      failure,
    }) => (
      <WithdrawalStatement
        quote={quote}
        reference={reference}
        name={name}
        typedName={typedName}
        onNameChange={setTypedName}
        pending={pending}
        refundChanged={refundChanged}
        failure={failure}
        onConfirm={() => {
          if (pending) return;
          setNameAttempted(true);
          const payload = withdrawalSubmission(
            name,
            typedName,
            locale,
            quote.refundTermsKey
          );
          if (Option.isNone(payload)) return;
          setStatementQuote({ quote, refundChanged, nameRequired });
          withdraw(payload.value);
        }}
      />
    ),
  });
}

/**
 * The withdrawal statement (§1830a(3)–(4)): the contract, the name and the
 * receipt email the customer confirms, what they get back, and a separate
 * "Confirm withdrawal". No reason, address or signature.
 */
function WithdrawalStatement({
  quote,
  reference,
  name,
  typedName,
  onNameChange,
  pending,
  refundChanged,
  failure,
  onConfirm,
}: {
  readonly quote: CustomerWithdrawalQuote;
  readonly reference: string;
  readonly name: WithdrawalNameField;
  readonly typedName: string;
  readonly onNameChange: (name: string) => void;
  readonly pending: boolean;
  readonly refundChanged: boolean;
  readonly failure: Option.Option<WithdrawalConfirmationFailure>;
  readonly onConfirm: () => void;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const email = useWithdrawalEmail();
  const basis = quote.refundBasis;
  return (
    <View style={styles.screen}>
      <ScrollScreen>
        <View style={styles.stack}>
          <Notice
            tone="info"
            message={
              refundChanged
                ? m.withdrawalRefundChanged({}, { locale })
                : undefined
            }
          />
          {/* Kept mounted so assistive tech announces a failed confirmation. */}
          <Notice
            tone="error"
            email={email}
            message={Option.getOrUndefined(
              Option.map(failure, (current) =>
                confirmationFailureMessage(current, quote.receiptEmail, locale)
              )
            )}
          />
          <Card padding="none">
            <DetailRow label={m.withdrawalReservationReference({}, { locale })}>
              <Text numeric variant="bodyStrong">
                {reference}
              </Text>
            </DetailRow>
            <DetailRow
              divided
              label={m.withdrawalReservationLabel({}, { locale })}
            >
              <Text variant="bodyStrong">{quote.contractLabel}</Text>
            </DetailRow>
            {name.kind === "known" ? (
              <DetailRow
                divided
                label={m.withdrawalCustomerName({}, { locale })}
              >
                <Text variant="bodyStrong">{name.name}</Text>
              </DetailRow>
            ) : (
              <View style={[styles.detail, styles.divided]}>
                <TextField
                  label={m.withdrawalConfirmNameLabel({}, { locale })}
                  value={typedName}
                  onChangeText={onNameChange}
                  autoComplete="name"
                  disabled={pending}
                  error={
                    name.missing
                      ? m.withdrawalConfirmNameRequired({}, { locale })
                      : undefined
                  }
                />
              </View>
            )}
            <DetailRow
              divided
              label={m.withdrawalConfirmReceiptLabel({}, { locale })}
            >
              <Text variant="bodyStrong">{quote.receiptEmail}</Text>
            </DetailRow>
          </Card>

          <Card>
            <View style={styles.amountRow}>
              <Text variant="body">
                {m.withdrawalPaidAmount({}, { locale })}
              </Text>
              <Text numeric variant="body" style={styles.amount}>
                {formatMoney(quote.paidAmount, locale)}
              </Text>
            </View>
            {basis.kind === "partial" && (
              <View style={styles.amountRow}>
                <Text variant="bodySmall" style={styles.muted}>
                  {(basis.unit === "hour"
                    ? m.withdrawalStartedHours
                    : m.withdrawalStartedDays)(
                    {
                      started: basis.total - basis.unstarted,
                      total: basis.total,
                    },
                    { locale }
                  )}
                </Text>
                <Text
                  numeric
                  variant="bodySmall"
                  style={[styles.amount, styles.muted]}
                >
                  {formatMoneyReduction(
                    {
                      ...quote.paidAmount,
                      value: quote.paidAmount.value - quote.refundAmount.value,
                    },
                    locale
                  )}
                </Text>
              </View>
            )}
            <View style={[styles.amountRow, styles.totalRow]}>
              <Text variant="bodyStrong">
                {m.withdrawalRefundAmount({}, { locale })}
              </Text>
              <Text numeric variant="bodyStrong" style={styles.amount}>
                {formatMoney(quote.refundAmount, locale)}
              </Text>
            </View>
            <Text variant="hint" style={styles.note}>
              {m.withdrawalConfirmRefundNote({}, { locale })}
            </Text>
          </Card>
        </View>
      </ScrollScreen>
      <ActionFooter>
        <Button
          variant="danger"
          label={m.withdrawalConfirmSubmit({}, { locale })}
          busy={pending}
          disabled={pending}
          onPress={onConfirm}
        />
        <Button
          variant="positive"
          label={m.withdrawalConfirmDecline({}, { locale })}
          disabled={pending}
          onPress={() => router.back()}
        />
      </ActionFooter>
    </View>
  );
}

/** What came of the last confirmation, and what the customer can do now. */
const confirmationFailureMessage = (
  failure: WithdrawalConfirmationFailure,
  receiptEmail: string,
  locale: AppLocale
) =>
  WithdrawalConfirmationFailure.$match(failure, {
    Failed: ({ error }) =>
      `${withdrawalErrorMessage(error, locale)} ${m.withdrawal_email_instead({}, { locale })}`,
    NotReceived: () => m.withdrawal_not_received({}, { locale }),
    Unconfirmed: ({ reason }) => {
      const email = emailWithBreak(receiptEmail);
      return Option.match(reason, {
        onNone: () => m.withdrawal_unconfirmed({ email }, { locale }),
        // What stopped the check stops another confirmation too.
        onSome: (error) =>
          [
            sharedViewErrorMessage(error, locale),
            m.withdrawal_unconfirmed_after_reason({ email }, { locale }),
          ].join(" "),
      });
    },
  });

/** A read-only line of the statement: what it is, then its value. */
function DetailRow({
  label,
  divided = false,
  children,
}: {
  readonly label: string;
  readonly divided?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <View style={[styles.detail, divided && styles.divided]}>
      <Text variant="caption">{label}</Text>
      {children}
    </View>
  );
}

const withdrawalErrorMessage = (error: CustomerViewError, locale: AppLocale) =>
  sharedViewErrorMessage(error, locale) ??
  m.account_error_unexpected({}, { locale });

/**
 * The quote didn't load: the shared failure copy, with a retry when it can
 * help, and where to email the withdrawal instead. Its alert mounts empty and
 * takes the message right after, as `ErrorState`'s does: screen readers often
 * skip a region inserted together with its text.
 */
function WithdrawalUnavailable({
  error,
  retrying,
  onRetry,
}: {
  readonly error: CustomerViewError;
  readonly retrying: boolean;
  readonly onRetry: () => void;
}) {
  const locale = useAppLocale();
  const message = withdrawalErrorMessage(error, locale);
  const emailInstead = m.withdrawal_email_instead({}, { locale });
  const email = useWithdrawalEmail();
  const [announced, setAnnounced] = useState<string>();
  const alert = `${message} ${emailInstead}`;
  useEffect(() => setAnnounced(alert), [alert]);
  return (
    <View style={styles.screen}>
      <ScrollScreen>
        {isRetryableViewError(error) ? (
          <ErrorState
            title={message}
            message={emailInstead}
            email={email}
            retryLabel={m.account_retry({}, { locale })}
            onRetry={onRetry}
            retrying={retrying}
          />
        ) : (
          <Notice tone="error" message={announced} email={email} />
        )}
      </ScrollScreen>
    </View>
  );
}

/** The refusals whose reason the app explains. */
const refusalMessages: Partial<
  Record<
    CustomerWithdrawalRefusedReason,
    typeof m.withdrawal_refused_period_ended
  >
> = {
  period_ended: m.withdrawal_refused_period_ended,
  already_withdrawn: m.withdrawal_refused_already,
};

function WithdrawalLoading() {
  const locale = useAppLocale();
  const detailWidths = ["48%", "74%", "48%", "62%"] as const;
  return (
    <SkeletonGroup
      label={m.withdrawal_loading({}, { locale })}
      style={styles.screen}
    >
      <ScrollScreen>
        <View style={styles.stack}>
          <Card padding="none">
            {[0, 1, 2, 3].map((row) => (
              <View
                key={row}
                style={[styles.loadingDetail, row > 0 && styles.divided]}
              >
                <Skeleton width={row === 0 ? 116 : 88} height={12} />
                <Skeleton width={detailWidths[row] ?? "48%"} height={18} />
              </View>
            ))}
          </Card>
          <Card>
            <View style={styles.loadingAmounts}>
              {[0, 1, 2].map((row) => (
                <View key={row} style={styles.amountRow}>
                  <Skeleton width={row === 2 ? "52%" : "42%"} height={16} />
                  <Skeleton width="23%" height={16} />
                </View>
              ))}
              <Skeleton width="92%" height={12} />
            </View>
          </Card>
        </View>
      </ScrollScreen>
      <ActionFooter>
        <View style={styles.loadingActions}>
          <Skeleton width="100%" height={touchTarget} radius={radius.pill} />
          <Skeleton width="100%" height={touchTarget} radius={radius.pill} />
        </View>
      </ActionFooter>
    </SkeletonGroup>
  );
}

/**
 * Why the customer can't withdraw online, with the way back; `notReceived`
 * after a confirmation nobody received. Unless the withdrawal is already
 * received it says where to write, since only this form is closed.
 */
function WithdrawalRefused({
  reason,
  notReceived = false,
}: {
  readonly reason: CustomerWithdrawalRefusedReason;
  readonly notReceived?: boolean;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const email = useWithdrawalEmail();
  const contact = (
    notReceived ? m.withdrawal_not_received_refused : m.withdrawal_refused_email
  )({}, { locale });
  const body = [
    refusalMessages[reason]?.({}, { locale }),
    reason !== "already_withdrawn" && contact,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <View style={styles.screen}>
      <ScrollScreen>
        <EmptyState
          icon={CircleAlert}
          title={m.withdrawalUnavailableTitle({}, { locale })}
          body={body}
          email={email}
          live="polite"
        />
      </ScrollScreen>
      <ActionFooter>
        <Button
          variant="secondary"
          label={m.withdrawal_back({}, { locale })}
          onPress={() => router.back()}
        />
      </ActionFooter>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: color.paper, flex: 1 },
  stack: { gap: space.lg },
  detail: { gap: 2, paddingHorizontal: space.lg, paddingVertical: 14 },
  divided: { borderTopColor: color.divider, borderTopWidth: 1 },
  loadingDetail: { gap: 4, paddingHorizontal: space.lg, paddingVertical: 14 },
  loadingAmounts: { gap: space.sm },
  // Inline footers shrink to their buttons. Give percentage blocks a basis.
  loadingActions: { gap: space.sm, minWidth: 196 },
  amountRow: {
    alignItems: "baseline",
    flexDirection: "row",
    gap: space.lg,
    justifyContent: "space-between",
    paddingVertical: space.xs,
  },
  amount: { flexShrink: 0, textAlign: "right" },
  muted: { color: color.ink2 },
  totalRow: {
    borderTopColor: color.divider,
    borderTopWidth: 1,
    marginTop: space.sm,
    paddingTop: space.md,
  },
  note: { marginTop: space.xs },
  receivedHead: { alignItems: "center", gap: space.lg, paddingTop: space.md },
  receivedIcon: {
    alignItems: "center",
    backgroundColor: color.positiveTint,
    borderRadius: 999,
    height: 72,
    justifyContent: "center",
    width: 72,
  },
  receivedTitle: { textAlign: "center" },
});

/**
 * The receipt of a submitted withdrawal (§1830a(5)): what, when, and the
 * refund. It replaces the statement, so going back never returns to it.
 * Without a `receipt` the withdrawal is recorded but its answer was lost: the
 * email still brings when it was submitted and the refund.
 */
function WithdrawalReceived({
  quote,
  receipt,
  reference,
}: {
  readonly quote: CustomerWithdrawalQuote;
  readonly receipt?: CustomerWithdrawalReceipt;
  readonly reference: string;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  // The confirmation already read the list again; closing returns to it.
  const close = () => router.dismissTo(reservationsHref);
  return (
    <View style={styles.screen}>
      <ScrollScreen>
        <View style={styles.stack}>
          <View style={styles.receivedHead}>
            <View style={styles.receivedIcon}>
              <Icon icon={CircleCheck} size={36} color={color.positiveInk} />
            </View>
            <Text
              variant="titleLarge"
              role="heading"
              style={styles.receivedTitle}
            >
              {m.withdrawalReceivedTitle({}, { locale })}
            </Text>
          </View>
          <Card padding="none">
            <DetailRow label={m.withdrawalReservationReference({}, { locale })}>
              <Text numeric variant="bodyStrong">
                {reference}
              </Text>
            </DetailRow>
            <DetailRow
              divided
              label={m.withdrawalReservationLabel({}, { locale })}
            >
              <Text variant="bodyStrong">{quote.contractLabel}</Text>
            </DetailRow>
            {receipt !== undefined && (
              <>
                <DetailRow
                  divided
                  label={m.withdrawalSubmittedAt({}, { locale })}
                >
                  <Text numeric variant="bodyStrong">
                    {Option.match(parseInstant(receipt.submittedAt), {
                      onNone: () => receipt.submittedAt,
                      onSome: (instant) =>
                        formatInstant(instant, locale, "date-time"),
                    })}
                  </Text>
                </DetailRow>
                <DetailRow
                  divided
                  label={m.withdrawalRefundAmount({}, { locale })}
                >
                  <Text numeric variant="bodyStrong">
                    {formatMoney(receipt.refundAmount, locale)}
                  </Text>
                </DetailRow>
              </>
            )}
          </Card>
          {/* Simple breaking keeps the address whole; Android's default
              strategy breaks it at a dot. */}
          <Text variant="bodySmall" textBreakStrategy="simple">
            {receipt === undefined
              ? m.withdrawal_recorded(
                  { email: emailWithBreak(quote.receiptEmail) },
                  { locale }
                )
              : m.withdrawalReceivedEmailed(
                  { email: emailWithBreak(receipt.receiptEmail) },
                  { locale }
                )}
          </Text>
        </View>
      </ScrollScreen>
      <ActionFooter>
        <Button
          variant="primary"
          label={m.withdrawalClose({}, { locale })}
          onPress={close}
        />
      </ActionFooter>
    </View>
  );
}
