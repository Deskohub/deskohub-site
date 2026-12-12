import type { ReservationHistory } from "./account/components/reservation-history";
import type { managePostOrderInvoice } from "./accounting/actions/manage-post-order-invoice";
import type { PostOrderInvoicePage } from "./accounting/components/post-order-invoice-page";
import type { applyDiscountCodeForm } from "./checkout/actions/apply-discount-code";
import type { clearDiscountCodeForm } from "./checkout/actions/clear-discount-code";
import type { continueReservationPayment } from "./checkout/actions/continue-reservation-payment";
import type { preparePaymentRetry } from "./checkout/actions/prepare-payment-retry";
import type { AddCheckoutStatusInvitee } from "./checkout/components/checkout-status-add-invitee-form";
import type { CheckoutStatusPage } from "./checkout/components/checkout-status-page";
import type { CheckoutStatusRoute } from "./checkout/components/checkout-status-route";
import type { ReservationCalendarDownload } from "./checkout/components/reservation-calendar-download";
import type { coworkReservationPage } from "./cowork/components/cowork-reservation-page";
import type { meetingRoomReservationPage } from "./meeting-room/components/meeting-room-reservation-page";
import type { officeReservationPage } from "./office/components/office-reservation-page";
import type { getAdvertisedPrices } from "./reservation/actions/get-advertised-price";
import type { preparePayState } from "./reservation/actions/prepare-pay-state";
import type { submitReservation } from "./reservation/actions/submit-reservation";
import type { ReservationAccessPage } from "./reservation/components/reservation-access-page";
import type { ReservationFormLegalCard } from "./reservation/components/reservation-form-legal-card";
import type { bookingDiscovery } from "./reservation/discovery";
import type { tableReservationPage } from "./team-table/components/table-reservation-page";
import type { ReservationWithdrawalLink } from "./withdrawal/components/reservation-withdrawal-link";

/** Website screens, Server Actions and page-local adapters for customer bookings. */
export type BookingBindings = {
  booking: {
    meetingRoomStartTimes: typeof meetingRoomReservationPage.loadContent;
    meetingRoomUnavailableDates: typeof meetingRoomReservationPage.loadContent;
    legalDocuments: typeof ReservationFormLegalCard;
    prepareCheckout: typeof preparePayState;
    applyDiscountCode: typeof applyDiscountCodeForm;
    clearDiscountCode: typeof clearDiscountCodeForm;
    acceptPriceChange: typeof submitReservation;
    choosePaymentMethod: typeof import("./checkout/components/checkout-pay-page-card").CheckoutPayMethodButtons;
    submitCheckout: typeof submitReservation;
    continuePayment: typeof continueReservationPayment;
    paymentState: typeof CheckoutStatusRoute;
    paymentReturn: typeof CheckoutStatusRoute;
    refreshStatus: typeof CheckoutStatusRoute;
    calendarLimitations: typeof coworkReservationPage.loadContent;
    activeReservations: typeof ReservationHistory;
    faqOccupancy: typeof coworkReservationPage.loadContent;
    officeSeatCapacity: typeof officeReservationPage.loadContent;
    calendarDiscounts: typeof getAdvertisedPrices;
    previewDiscountCode: typeof applyDiscountCodeForm;
    webQuote: typeof bookingDiscovery.quote;
  };
  teamTable: {
    offerings: typeof tableReservationPage.loadContent;
    availability: typeof tableReservationPage.loadContent;
    slots: typeof tableReservationPage.loadContent;
    quote: typeof getAdvertisedPrices;
    prepareCheckout: typeof tableReservationPage.loadContent;
    status: typeof CheckoutStatusRoute;
    addInvitees: AddCheckoutStatusInvitee;
  };
  reservations: {
    listOwn: typeof ReservationHistory;
    listInvited: typeof ReservationHistory;
    establishment: typeof ReservationAccessPage;
    status: typeof CheckoutStatusRoute;
    access: typeof ReservationAccessPage;
    paymentPage: typeof CheckoutStatusRoute;
    retryPayment: typeof preparePaymentRetry;
    withdrawalQuote: typeof ReservationWithdrawalLink;
    withdraw: typeof ReservationWithdrawalLink;
    addInvitees: AddCheckoutStatusInvitee;
    resendInvitation: typeof CheckoutStatusPage;
    invoice: typeof ReservationHistory;
    postOrderInvoice:
      | typeof PostOrderInvoicePage
      | typeof managePostOrderInvoice;
    invoiceState: typeof PostOrderInvoicePage;
    calendar: typeof ReservationCalendarDownload;
  };
};
