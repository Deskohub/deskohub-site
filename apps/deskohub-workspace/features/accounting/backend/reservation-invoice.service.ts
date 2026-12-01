import {
  type DotyposConditionalWriteFailure,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { toDotyposCustomerBillingDetails } from "@deskohub/workspace-backend/features/accounting/billing-identity";
import {
  getPostOrderContext as loadPostOrderInvoiceContext,
  type PostOrderInvoiceAccess,
  type PostOrderInvoiceState,
} from "@deskohub/workspace-backend/features/accounting/post-order-invoice-context";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import type { InvoiceBuyerAddress } from "@deskohub/workspace-domain/features/accounting/billing-identity";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer } from "effect";
import type { InvoiceBuyer } from "@/features/accounting/invoice";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import type { WorkspaceReservationDetailsMalformedError } from "@/features/reservation/backend/stored-reservation-details.server";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { getReservationInvoiceBuyer } from "@/features/reservation/reservation-billing";
import { ReservationInvoiceService as InvoiceService } from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice.service";
import { Layer } from "effect";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { AccountingStorage } from "./accounting-storage";
import { InvoiceEmailDeliveryService } from "./invoice-email-delivery.service";

export type {
  IReservationInvoiceService,
  PostOrderInvoiceState,
} from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice.service";

export class ReservationInvoiceService extends InvoiceService {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        AccountingStorage.Live,
        WorkspaceDotyposLayer,
        WorkspaceReservationRepository.Live,
        InvoiceEmailDeliveryService.Live
      )
    ),
    Layer.orDie
  );
}
