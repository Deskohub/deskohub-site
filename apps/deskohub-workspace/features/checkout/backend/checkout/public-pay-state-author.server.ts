import "server-only";

export {
  getOrderPaymentMethods,
  isEntryPackFunded,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/order-payment-methods";

import { readPublicPayStatePayment as readPayment } from "@deskohub/workspace-backend/features/checkout/backend/checkout/public-reservation-payment-window";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAccountReservationOwnership } from "@/features/account/backend/customer-account-reservation-ownership";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import type { FioReceivingAccountDisplay } from "../fio/fio-accounts.service";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { getPublicReservationPaymentAccount } from "./public-reservation-payment-account";

export const PublicReservationAuthor =
  CustomerAccountReservationOwnership.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );

export const publicPayStateAuthorServices = Layer.mergeAll(
  PublicReservationAuthor,
  WorkspaceReservationRepository.Live,
  QrPaymentRepository.Default.pipe(Layer.provide(WorkspaceDatabase.Default)),
  SealedStateKeys.Default
);

export const readPublicPayStatePayment = (
  input: Parameters<typeof readPayment>[0],
  defaultAccount: FioReceivingAccountDisplay | undefined
) => readPayment(input, defaultAccount, getPublicReservationPaymentAccount);
