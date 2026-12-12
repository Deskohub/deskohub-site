import type { InvoicesScreen } from "./account/invoices/invoices-screen";
import type { ReservationAccessScreen } from "./account/reservations/access-screen";
import type { OrderPeopleSection } from "./account/reservations/order-people-section";
import type { OrderStatusScreen } from "./account/reservations/order-status-screen";
import type { PostOrderInvoiceAction } from "./account/reservations/post-order-invoice-action";
import type { ReservationsListScreen } from "./account/reservations/reservations-list-screen";
import type { TeamTableInviteeForm } from "./account/reservations/team-table-invitee-form";
import type { WithdrawalScreen } from "./account/reservations/withdrawal-screen";
import type { CheckoutScreen } from "./booking/checkout-screen/checkout-screen";
import type {
  bookingDiscovery,
  legalDocumentsAtom,
  meetingRoomStartTimesAtom,
  teamTableCalendarAtom,
  teamTableOfferingsAtom,
  teamTableSlotsAtom,
} from "./booking/data/booking-queries";
import type { CoworkBookingScreen } from "./booking/family/cowork-booking-screen";
import type { MeetingRoomBookingScreen } from "./booking/family/meeting-room-booking-screen";
import type { OfficeBookingScreen } from "./booking/family/office-booking-screen";
import type { TeamTableBookingScreen } from "./booking/family/team-table-booking-screen";

/** Expo screens and customer API adapters for booking journeys. */
export type BookingBindings = {
  booking: {
    meetingRoomStartTimes: typeof meetingRoomStartTimesAtom;
    meetingRoomUnavailableDates: typeof MeetingRoomBookingScreen;
    legalDocuments: typeof legalDocumentsAtom;
    prepareCheckout: typeof CheckoutScreen;
    applyDiscountCode: typeof CheckoutScreen;
    clearDiscountCode: typeof CheckoutScreen;
    acceptPriceChange: typeof CheckoutScreen;
    choosePaymentMethod: typeof import("./booking/checkout-screen/details-step").DetailsStep;
    submitCheckout: typeof CheckoutScreen;
    continuePayment: typeof OrderStatusScreen;
    paymentState: typeof OrderStatusScreen;
    paymentReturn: typeof CheckoutScreen;
    refreshStatus: typeof OrderStatusScreen;
    calendarLimitations: typeof CoworkBookingScreen;
    activeReservations: typeof ReservationsListScreen;
    faqOccupancy: typeof CoworkBookingScreen;
    officeSeatCapacity: typeof OfficeBookingScreen;
    calendarDiscounts: typeof bookingDiscovery.offerings;
    previewDiscountCode: typeof CheckoutScreen;
    webQuote: typeof bookingDiscovery.quote;
  };
  teamTable: {
    offerings: typeof teamTableOfferingsAtom;
    availability: typeof teamTableCalendarAtom;
    slots: typeof teamTableSlotsAtom;
    quote: typeof bookingDiscovery.quote;
    prepareCheckout: typeof TeamTableBookingScreen;
    status: typeof OrderStatusScreen;
    addInvitees: typeof TeamTableInviteeForm;
  };
  reservations: {
    listOwn: typeof ReservationsListScreen;
    listInvited: typeof ReservationsListScreen;
    establishment: typeof OrderStatusScreen;
    status: typeof OrderStatusScreen;
    access: typeof ReservationAccessScreen;
    paymentPage: typeof OrderStatusScreen;
    retryPayment: typeof OrderStatusScreen;
    withdrawalQuote: typeof WithdrawalScreen;
    withdraw: typeof WithdrawalScreen;
    addInvitees: typeof OrderPeopleSection | typeof TeamTableInviteeForm;
    resendInvitation: typeof OrderPeopleSection;
    invoice: typeof OrderStatusScreen | typeof InvoicesScreen;
    postOrderInvoice: typeof PostOrderInvoiceAction;
    invoiceState: typeof OrderStatusScreen;
    calendar: typeof OrderStatusScreen;
  };
};
