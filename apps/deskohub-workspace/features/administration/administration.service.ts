import type {
  DotyposCustomerId,
  DotyposReadFailure,
  DotyposReservationId,
} from "@deskohub/dotypos";
import { RestoredInvoicePlans } from "@deskohub/workspace-backend/features/accounting/backend/restored-invoice-plan";
import {
  type AdministrationBookingDetail,
  type AdministrationBookingListInput,
  type AdministrationBookingPage,
  makeAdministrationBookingReads,
} from "@deskohub/workspace-backend/features/administration/administration-booking-reads";
import {
  type AdministrationCustomerActivity,
  type AdministrationCustomerExportInput,
  type AdministrationCustomerListInput,
  type AdministrationCustomerReservationActivity,
  type CustomerReservationsInput,
  makeAdministrationCustomerReads,
} from "@deskohub/workspace-backend/features/administration/administration-customer-reads";
import {
  type AdministrationOverview,
  type AdministrationOverviewSource,
  makeAdministrationOverviewReads,
} from "@deskohub/workspace-backend/features/administration/administration-overview-reads";
import {
  type AdministrationCustomerSummary,
  type AdministrationReservationActivity,
  type AdministrationReservationSummary,
  makeAdministrationReadCore,
  type ReservationFamilyExclusion,
} from "@deskohub/workspace-backend/features/administration/administration-read-core";
import {
  type AdministrationReservationDetail,
  type AdministrationReservationExportInput,
  type AdministrationReservationPage,
  makeAdministrationReservationReads,
  type ReservationListInput,
} from "@deskohub/workspace-backend/features/administration/administration-reservation-reads";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationAuthorDirectory } from "@/features/account";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import type { WorkspaceReservationDetailsMalformedError } from "@/features/reservation/backend/stored-reservation-details.server";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import {
  type IPaymentAdministrationService,
  PaymentAdministrationService,
} from "./payment-administration.service";
import { PostHogReservationHistory } from "./posthog-reservation-history";
import type { AdministrationListSourceUnavailableError } from "./provider-read-policy";
import type { AdministrationReservationProduct } from "./reservation-product";

export type {
  AdministrationBookingDetail,
  AdministrationBookingListInput,
  AdministrationBookingPage,
} from "@deskohub/workspace-backend/features/administration/administration-booking-reads";
export type {
  AdministrationCustomerActivity,
  AdministrationCustomerExportInput,
  AdministrationCustomerListInput,
  AdministrationCustomerMarketingConsent,
  AdministrationCustomerReservationActivity,
  AdministrationCustomerReservationActivityCategory,
  AdministrationCustomerTransaction,
} from "@deskohub/workspace-backend/features/administration/administration-customer-reads";
export {
  type AdministrationOverview,
  type AdministrationOverviewMetric,
  type AdministrationOverviewSource,
  getAdministrationReservationOverview,
} from "@deskohub/workspace-backend/features/administration/administration-overview-reads";
export type {
  AdministrationBookingSummary,
  AdministrationCustomerSummary,
  AdministrationPaymentAttempt,
  AdministrationReservationActivity,
  AdministrationReservationActivityDate,
  AdministrationReservationSummary,
} from "@deskohub/workspace-backend/features/administration/administration-read-core";
export type {
  AdministrationReservationAccessGrant,
  AdministrationReservationDetail,
  AdministrationReservationExportInput,
  AdministrationReservationListInput,
  AdministrationReservationPage,
  AdministrationTimelineItem,
} from "@deskohub/workspace-backend/features/administration/administration-reservation-reads";

export class AdministrationService extends Context.Service<
  AdministrationService,
  {
    readonly loadOverviewSource: () => Effect.Effect<
      AdministrationOverviewSource,
      EffectDrizzleQueryError
    >;
    readonly loadOverview: (
      source: AdministrationOverviewSource
    ) => Effect.Effect<AdministrationOverview, EffectDrizzleQueryError>;
    /**
     * Reservations with a paid Nexi attempt awaiting refund work, or a
     * customer's withdrawal owing a refund that its cancellation hasn't
     * marked yet.
     */
    readonly countReservationsNeedingRefund: () => Effect.Effect<
      number,
      EffectDrizzleQueryError
    >;
    readonly listReservations: (input: ReservationListInput) => Effect.Effect<
      AdministrationReservationPage & {
        readonly dateFilterUnavailable: boolean;
        readonly dateSortUnavailable: boolean;
      },
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    /**
     * Every reservation the list filters match, in list order, for a file
     * export. Where the list would show Dotypos details as unavailable, the
     * export fails with `AdministrationListSourceUnavailableError`.
     */
    readonly exportReservations: (
      input: AdministrationReservationExportInput
    ) => Effect.Effect<
      readonly AdministrationReservationSummary[],
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | AdministrationListSourceUnavailableError
    >;
    readonly loadReservation: (
      id: WorkspaceReservationId,
      relatedReservations?: ReservationFamilyExclusion
    ) => Effect.Effect<
      AdministrationReservationDetail | null,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadReservationProduct: (
      id: WorkspaceReservationId
    ) => Effect.Effect<
      AdministrationReservationProduct | null,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly findReservationId: (
      identifier: string
    ) => Effect.Effect<WorkspaceReservationId | null, EffectDrizzleQueryError>;
    readonly listBookings: (
      input: AdministrationBookingListInput
    ) => Effect.Effect<
      AdministrationBookingPage,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | DotyposReadFailure
    >;
    readonly loadBooking: (
      id: DotyposReservationId
    ) => Effect.Effect<
      AdministrationBookingDetail | null,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | DotyposReadFailure
    >;
    readonly loadBookingBreadcrumb: (
      id: DotyposReservationId
    ) => Effect.Effect<
      { readonly startsAt: string; readonly tableName: string | null } | null,
      EffectDrizzleQueryError | DotyposReadFailure
    >;
    readonly listCustomers: (
      input: AdministrationCustomerListInput
    ) => Effect.Effect<
      {
        readonly dateFilterUnavailable: boolean;
        readonly items: readonly AdministrationCustomerSummary[];
        readonly page: number;
        readonly pageCount: number;
        readonly total: number;
      },
      EffectDrizzleQueryError
    >;
    /**
     * Every customer the list filters match, in list order, for a file export.
     * Where the list would show Dotypos details as unavailable, the export
     * fails with `AdministrationListSourceUnavailableError`.
     */
    readonly exportCustomers: (
      input: AdministrationCustomerExportInput
    ) => Effect.Effect<
      readonly AdministrationCustomerSummary[],
      EffectDrizzleQueryError | AdministrationListSourceUnavailableError
    >;
    readonly loadCustomerReservations: (
      input: CustomerReservationsInput
    ) => Effect.Effect<
      AdministrationReservationPage,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadCustomerActivity: (
      customerId: DotyposCustomerId,
      options?: ReservationFamilyExclusion
    ) => Effect.Effect<
      AdministrationCustomerActivity,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    /** Same bounded history as the dashboard, failing instead of degrading provider reads. */
    readonly loadCustomerActivityStrict: (
      customerId: DotyposCustomerId
    ) => Effect.Effect<
      AdministrationCustomerActivity,
      | EffectDrizzleQueryError
      | WorkspaceReservationDetailsMalformedError
      | AdministrationListSourceUnavailableError
    >;
    readonly loadCustomerReservationActivity: (
      customerId: DotyposCustomerId
    ) => Effect.Effect<
      AdministrationCustomerReservationActivity,
      EffectDrizzleQueryError | WorkspaceReservationDetailsMalformedError
    >;
    readonly loadReservationActivity: () => Effect.Effect<
      AdministrationReservationActivity,
      EffectDrizzleQueryError
    >;
    readonly listOrders: IPaymentAdministrationService["listOrders"];
    readonly loadOrder: IPaymentAdministrationService["loadOrder"];
    readonly listOperations: IPaymentAdministrationService["listOperations"];
    readonly loadOperation: IPaymentAdministrationService["loadOperation"];
  }
>()("@deskohub-workspace/administration/AdministrationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const paymentAdministration = yield* PaymentAdministrationService;
      const readCore = yield* makeAdministrationReadCore;
      const {
        countReservationsNeedingRefund,
        listReservations,
        exportReservations,
        loadReservation,
        loadReservationProduct,
        findReservationId,
      } = yield* makeAdministrationReservationReads(readCore);

      const { listBookings, loadBooking, loadBookingBreadcrumb } =
        yield* makeAdministrationBookingReads(readCore);
      const {
        listCustomers,
        exportCustomers,
        loadCustomerReservations,
        loadCustomerActivity,
        loadCustomerActivityStrict,
        loadCustomerReservationActivity,
      } = yield* makeAdministrationCustomerReads(readCore);

      const { loadOverviewSource, loadOverview, loadReservationActivity } =
        yield* makeAdministrationOverviewReads;

      return {
        loadOverviewSource,
        loadOverview,
        countReservationsNeedingRefund,
        listReservations,
        exportReservations,
        loadReservation,
        loadReservationProduct,
        findReservationId,
        listBookings,
        loadBooking,
        loadBookingBreadcrumb,
        listCustomers,
        exportCustomers,
        loadCustomerReservations,
        loadCustomerActivity,
        loadCustomerActivityStrict,
        loadCustomerReservationActivity,
        loadReservationActivity,
        listOrders: paymentAdministration.listOrders,
        loadOrder: paymentAdministration.loadOrder,
        listOperations: paymentAdministration.listOperations,
        loadOperation: paymentAdministration.loadOperation,
      };
    })
  ).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provide(AdministrationCustomerDirectory.Default)
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        WorkspaceReservationRepository.Live,
        PaymentAdministrationService.Live,
        PostHogReservationHistory.Live,
        ReservationAuthorDirectory.Live,
        RestoredInvoicePlans.Default.pipe(Layer.provide(AccountingStorage.Live))
      )
    )
  );
}
