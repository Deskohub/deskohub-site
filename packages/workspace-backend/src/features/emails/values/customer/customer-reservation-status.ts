import * as m from "@deskohub/i18n/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  getAdministrationReservationStatusLabel,
  getAdministrationReservationStatusNoteLabel,
} from "@deskohub/workspace-domain/features/administration/reservation-presentation";
import type {
  AdministrationReservationStatusCode,
  getAdministrationReservationNote,
} from "@deskohub/workspace-domain/features/administration/reservation-status-labels";

type Wording = (locale: Locale) => string;

/**
 * Statuses the administration words as work for staff, such as a refund to
 * make or a payment to look into, as the customer they concern reads them.
 */
const statusWordings: Partial<
  Record<AdministrationReservationStatusCode, Wording>
> = {
  recovering_payment: (locale) =>
    m.emailReservationBeingConfirmed({}, { locale }),
  recovery_review: (locale) => m.emailReservationBeingChecked({}, { locale }),
  confirmation_issue: (locale) =>
    m.emailReservationBeingChecked({}, { locale }),
  refund_required: (locale) => m.emailRefundPending({}, { locale }),
  cancellation_issue: (locale) =>
    getAdministrationReservationStatusLabel("cancelling", locale),
  abandoned: (locale) => m.emailReservationNotCompleted({}, { locale }),
  withdrawn: (locale) => m.emailReservationWithdrawn({}, { locale }),
};

type ReservationNote = NonNullable<
  ReturnType<typeof getAdministrationReservationNote>
>;

const statusNoteWordings: Partial<Record<ReservationNote, Wording>> = {
  needs_refund: (locale) => m.emailRefundPending({}, { locale }),
  refund_required: (locale) => m.emailRefundPending({}, { locale }),
  recovery_in_progress: (locale) =>
    m.emailReservationBeingConfirmed({}, { locale }),
  recovery_review: (locale) => m.emailReservationBeingChecked({}, { locale }),
  payment_review: (locale) => m.emailPaymentBeingChecked({}, { locale }),
  cancelled_in_dotypos: (locale) =>
    getAdministrationReservationStatusLabel("cancelled", locale),
  confirmed_in_dotypos: (locale) =>
    m.emailReservationBeingChecked({}, { locale }),
  restoration_unfinished: (locale) =>
    m.emailReservationBeingChecked({}, { locale }),
};

/** A reservation's status as an email tells it to its customer. */
export const customerReservationStatusLabel = (
  code: AdministrationReservationStatusCode,
  locale: Locale
) =>
  statusWordings[code]?.(locale) ??
  getAdministrationReservationStatusLabel(code, locale);

/** A reservation's status note as an email tells it to its customer. */
export const customerReservationStatusNoteLabel = (
  note: ReservationNote,
  locale: Locale
) =>
  statusNoteWordings[note]?.(locale) ??
  getAdministrationReservationStatusNoteLabel(note, locale);
