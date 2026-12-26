import type {
  DotyposCustomerId,
  DotyposReservationId,
} from "@deskohub/dotypos";
import type { Effect } from "effect";
import type {
  FulfillmentState,
  PaymentAttemptState,
  PaymentAttemptUnpaidOutcome,
  PaymentState,
  ReservationState,
  WebhookEventState,
} from "@/db/schema";
import type { Locale } from "@/features/i18n";
import type {
  CheckoutAttemptKey,
  CheckoutSessionKey,
  PaymentAttemptId,
  StoredWebhookEventId,
} from "../features/checkout/checkout-identifiers";
import type { MeetingRoomReservationDuration } from "../features/reservation/meeting-room-reservation-duration";
import type {
  StoredWorkspaceReservationDetails,
  WorkspaceReservationId,
} from "../features/reservation/persistence-contracts";
import type { ReservationInterval } from "../features/reservation/reservation-interval";
import type { OpenE2EBrowserSession } from "./browser-session";
import type { WorkspaceE2EStepRunner } from "./case-runner";
import type { ReservationFormPreparation } from "./checkout/reservation-form-preparation";
import type { DatasourceConfig, WorkspaceE2EConfig } from "./config";
import type { WorkspaceE2EHostedPaymentPermitService } from "./coordination/hosted-payment-permit.service";
import type { WorkspaceE2EProviderVerificationPermitService } from "./coordination/provider-verification-permit.service";
import type { WorkspaceE2EError } from "./errors";
import type { E2EDatabase } from "./integrations/database.service";

export type CheckoutRow = {
  reservation_id: WorkspaceReservationId;
  checkout_session_key: CheckoutSessionKey;
  checkout_attempt_key: CheckoutAttemptKey;
  correlation_id: string;
  dotypos_customer_id: DotyposCustomerId | null;
  dotypos_reservation_id: DotyposReservationId | null;
  reservation_state: ReservationState;
  payment_state: PaymentState;
  fulfillment_state: FulfillmentState;
  active_payment_attempt_id: PaymentAttemptId | null;
  reservation_details: unknown;
  locale: string;
  reservation_created_at: Temporal.Instant | null;
  reservation_hold_expires_at: Temporal.Instant | null;
  reservation_confirmed_at: Temporal.Instant | null;
  reservation_cancelled_at: Temporal.Instant | null;
  reservation_hold_expired_at: Temporal.Instant | null;
  paid_at: Temporal.Instant | null;
  fulfilled_at: Temporal.Instant | null;
  fulfillment_failed_at: Temporal.Instant | null;
  failure_code: string | null;
  fulfillment_failure_code: string | null;
  payment_attempt_id: PaymentAttemptId | null;
  provider: string | null;
  provider_order_id: string | null;
  security_token: string | null;
  payment_attempt_state: PaymentAttemptState | null;
  payment_attempt_created_at: Temporal.Instant | null;
  amount_value: number | null;
  amount_exponent: number | null;
  currency: string | null;
  provider_redirect_url: string | null;
  last_webhook_event_id: string | null;
  last_provider_operation_id: string | null;
  last_provider_status: string | null;
  payment_failure_code: string | null;
  payment_unpaid_outcome: PaymentAttemptUnpaidOutcome | null;
  webhook_id: StoredWebhookEventId | null;
  webhook_provider: string | null;
  webhook_event_id: string | null;
  webhook_provider_order_id: string | null;
  webhook_processed_at: Temporal.Instant | null;
  webhook_state: WebhookEventState | null;
  webhook_error_code: string | null;
};

export type CheckoutData = {
  readonly checkoutUrl: string;
  readonly date: string;
  readonly email: string;
  readonly expectedReservationDetails: StoredWorkspaceReservationDetails;
  readonly locale: Locale;
  readonly meetingRoom?: {
    readonly duration: MeetingRoomReservationDuration;
    readonly endsAt: ReservationInterval["endsAt"];
    readonly startDateTime: string;
    readonly startsAt: ReservationInterval["startsAt"];
  };
  readonly office?: {
    readonly endsAt: ReservationInterval["endsAt"];
    readonly endsOn: string;
    readonly seats: number;
    readonly startsAt: ReservationInterval["startsAt"];
    readonly startsOn: string;
  };
  readonly table?: {
    readonly checkoutInvitees: readonly string[];
    readonly date: string;
    readonly endsAt: ReservationInterval["endsAt"];
    readonly endTime: string;
    readonly seats: number;
    readonly startsAt: ReservationInterval["startsAt"];
    readonly startTime: string;
  };
  readonly name: string;
  readonly orderIdHint: string;
  readonly phone: string;
  /** Checkout pays with a tokenized card enrolled by this same account case. */
  readonly savedCard?: true;
};

export type CheckoutFlow = {
  readonly id: string;
  readonly makeData: (
    config: WorkspaceE2EConfig,
    datasourceConfig: DatasourceConfig,
    date: string
  ) => Effect.Effect<CheckoutData | undefined, WorkspaceE2EError>;
  readonly toReservationPreparation: (
    data: CheckoutData
  ) => ReservationFormPreparation;
};

export type CheckoutFlowState = {
  checkoutRow?: CheckoutRow;
  cleanupComplete?: boolean;
  completedDotyposReservationId?: DotyposReservationId;
  data: CheckoutData;
  orderId?: WorkspaceReservationId;
  startedAt?: Date;
};

export type PaymentTerminalScenario = {
  readonly failureCode: string;
  readonly id: string;
  readonly providerStatus: string;
  readonly state: "cancelled" | "failed";
  readonly titlePattern: RegExp;
  /**
   * A hosted failure uses the provider's failure control. An injected
   * terminal state is written after the hosted payment opens.
   */
  readonly trigger: "hosted_failure" | "injected";
};

/** What a running case gets from the case pool. */
export type WorkspaceE2ECaseContext = {
  /**
   * The case's own browser session, opened on first use; a session that
   * fails to open fails the step that first needs it.
   */
  readonly openSession: OpenE2EBrowserSession;
  /**
   * Another session in its own browser context, such as a second visitor's;
   * the test's Scope owns it as it owns the case's session. Each run of the
   * returned effect opens a new session, which `name` labels.
   */
  readonly openSeparateSession: (name: string) => OpenE2EBrowserSession;
  readonly runStep: WorkspaceE2EStepRunner;
};

export type WorkspaceE2ECase = {
  /**
   * Rebinds the case to book as the signed-in checkout booker's own account,
   * so post-fulfillment customer views (such as Door Access) authorize the
   * same browser session without switching to someone-else mode.
   */
  readonly bindAccountContact?: (
    contact: Pick<CheckoutData, "email" | "name" | "phone">
  ) => WorkspaceE2ECase;
  readonly checkoutStates: readonly CheckoutFlowState[];
  /**
   * Optional per-case cleanup run during `case-finalization` after `onFailure`
   * captures artifacts and outside the case watchdog.
   */
  readonly cleanup?: (
    context: Pick<WorkspaceE2ECaseContext, "openSeparateSession">
  ) => Effect.Effect<void, never, E2EDatabase>;
  readonly id: string;
  readonly timeoutMs: number;
  readonly execute: (
    context: WorkspaceE2ECaseContext
  ) => Effect.Effect<
    void,
    WorkspaceE2EError,
    | E2EDatabase
    | WorkspaceE2EHostedPaymentPermitService
    | WorkspaceE2EProviderVerificationPermitService
  >;
};
