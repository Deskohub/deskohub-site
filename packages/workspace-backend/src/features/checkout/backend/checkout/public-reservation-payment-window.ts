import { isCustomerAccountRefusal } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { currentPreciseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Option } from "effect";
import { logUnavailableFailure } from "../../../../shared/answer-unavailable";
import { CustomerAccountReservationOwnership } from "../../../account/backend/customer-account-reservation-ownership";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";
import {
  FioAccounts,
  type FioReceivingAccountDisplay,
} from "../fio/fio-accounts.service";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { requirePayStateAuthor } from "./pay-state-author";
import { isOrderBoundPayState } from "./pay-state-contract";
import { QrPaymentsReleaseGate } from "./qr-payments-release-gate";

export type PublicReservationPaymentAccount = (
  accountKey?: string
) => Effect.Effect<
  FioReceivingAccountDisplay | undefined,
  never,
  FioAccounts | QrPaymentsReleaseGate
>;

export const makePublicReservationPaymentAccount = (
  mockOnly: () => boolean
): PublicReservationPaymentAccount =>
  Effect.fnUntraced(function* (accountKey?: string) {
    if (mockOnly()) return undefined;
    if (!(yield* QrPaymentsReleaseGate.isOpen)) return undefined;
    const accounts = yield* FioAccounts;
    const account =
      accountKey === undefined
        ? accounts.getDefaultReceivingAccount()
        : accounts.getReceivingAccountDisplay(accountKey);
    if (accountKey === undefined && !account) {
      yield* Effect.logWarning(
        "QR payments gate is open, but no default Fio receiving account is configured."
      );
    }
    return account;
  });

/** Only the active author can pay using the commitment already recorded. */
export const readAuthorPaymentWindow = Effect.fn(
  "checkout.readAuthorPaymentWindow"
)(function* (
  orderId: WorkspaceReservationId,
  getPublicReservationPaymentAccount: PublicReservationPaymentAccount
) {
  if (!(yield* getPublicReservationPaymentAccount())) return undefined;
  const ownership = yield* CustomerAccountReservationOwnership;
  const author = yield* ownership.activeAccountId.pipe(
    Effect.tapError((error) =>
      isCustomerAccountRefusal(error)
        ? Effect.void
        : logUnavailableFailure("unavailable", error)
    ),
    Effect.option
  );
  if (Option.isNone(author)) return undefined;

  const reservations = yield* WorkspaceReservationRepository;
  const reservation = yield* reservations.findById(orderId);
  if (
    !reservation ||
    reservation.authorAccountId !== author.value ||
    reservation.agentClientId ||
    reservation.reservationState !== "held" ||
    reservation.paymentState !== "pending" ||
    !reservation.activePaymentAttemptId
  )
    return undefined;

  const payments = yield* QrPaymentRepository;
  const window = yield* payments.findPaymentWindow(orderId);
  const now = yield* currentPreciseInstant;
  if (!window || Temporal.Instant.compare(window.expiresAt, now) <= 0)
    return undefined;
  const account = yield* getPublicReservationPaymentAccount(window.accountKey);
  return account ? { window, account, reservation } : undefined;
});

export const readPublicPayStatePayment = Effect.fn(
  "checkout.readPublicPayStatePayment"
)(function* (
  input: Omit<Parameters<typeof requirePayStateAuthor>[0], "accountId">,
  defaultAccount: FioReceivingAccountDisplay | undefined,
  getPublicReservationPaymentAccount: PublicReservationPaymentAccount
) {
  const ownership = yield* CustomerAccountReservationOwnership;
  const accountId = yield* ownership.activeAccountId;
  const state = yield* requirePayStateAuthor({ ...input, accountId });
  if (
    isOrderBoundPayState(state) ||
    state.changedKeys ||
    state.acceptedTotal.currency !== "CZK" ||
    state.acceptedTotal.value <= 0
  )
    return undefined;

  const reservations = yield* WorkspaceReservationRepository;
  const reservation = yield* reservations.findById(state.orderId);
  if (
    !reservation ||
    reservation.authorAccountId !== accountId ||
    reservation.agentClientId
  )
    return undefined;
  if (reservation.paymentState === "paid") return { kind: "paid" } as const;
  if ("entryPack" in state.quote && state.quote.entryPack) {
    return { kind: "card_only" } as const;
  }
  if (!defaultAccount || reservation.reservationState !== "held")
    return undefined;

  const payments = yield* QrPaymentRepository;
  const window = yield* payments.findPaymentWindow(state.orderId);
  if (window) {
    const now = yield* currentPreciseInstant;
    if (
      reservation.paymentState !== "pending" ||
      Temporal.Instant.compare(window.expiresAt, now) <= 0
    )
      return undefined;
    const account = yield* getPublicReservationPaymentAccount(
      window.accountKey
    );
    return (
      account && { kind: "account" as const, accountKey: account.accountKey }
    );
  }

  // A payment started before QR was available stays on its original path.
  return reservation.paymentState === "not_started" &&
    !reservation.activePaymentAttemptId
    ? { kind: "account" as const, accountKey: defaultAccount.accountKey }
    : undefined;
});
