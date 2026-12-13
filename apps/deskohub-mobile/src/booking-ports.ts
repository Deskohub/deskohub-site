import type InvoicesRoute from "../app/(account)/(tabs)/account/invoices";
import type OrderStatusRoute from "../app/(account)/(tabs)/reservations/[orderId]/index";
import type ReservationsListRoute from "../app/(account)/(tabs)/reservations/index";
import type CheckoutRoute from "../app/(account)/book/checkout";
import type CoworkBookingRoute from "../app/(account)/book/cowork";
import type MeetingRoomBookingRoute from "../app/(account)/book/meeting-room";
import type OfficeBookingRoute from "../app/(account)/book/office";
import type TeamTableBookingRoute from "../app/(account)/book/table";
import type ReservationAccessRoute from "../app/(account)/reservations/[orderId]/access";
import type WithdrawalRoute from "../app/(account)/reservations/[orderId]/withdraw";
import type { OrderPeopleSection } from "./account/reservations/order-people-section";
import type { OrderControlBindings } from "./account/reservations/order-status-screen";
import type { TeamTableInviteeForm } from "./account/reservations/team-table-invitee-form";
import type {
  bookingDiscovery,
  legalDocumentsAtom,
  meetingRoomStartTimesAtom,
  teamTableCalendarAtom,
  teamTableOfferingsAtom,
  teamTableSlotsAtom,
} from "./booking/data/booking-queries";

/** Expo screens and customer API adapters for booking journeys. */
export type BookingBindings = {
  booking: {
    meetingRoomStartTimes: typeof meetingRoomStartTimesAtom;
    meetingRoomUnavailableDates: typeof MeetingRoomBookingRoute;
    legalDocuments: typeof legalDocumentsAtom;
    prepareCheckout: typeof CheckoutRoute;
    applyDiscountCode: typeof CheckoutRoute;
    clearDiscountCode: typeof CheckoutRoute;
    acceptPriceChange: typeof CheckoutRoute;
    choosePaymentMethod: typeof import("./booking/checkout-screen/details-step").DetailsStep;
    submitCheckout: typeof CheckoutRoute;
    continuePayment: typeof OrderStatusRoute;
    paymentState: typeof OrderStatusRoute;
    paymentReturn: typeof CheckoutRoute;
    refreshStatus: typeof OrderStatusRoute;
    calendarLimitations: typeof CoworkBookingRoute;
    officeSeatCapacity: typeof OfficeBookingRoute;
    calendarDiscounts: typeof bookingDiscovery.offerings;
    previewDiscountCode: typeof CheckoutRoute;
    webQuote: typeof bookingDiscovery.quote;
  };
  teamTable: {
    offerings: typeof teamTableOfferingsAtom;
    availability: typeof teamTableCalendarAtom;
    slots: typeof teamTableSlotsAtom;
    quote: typeof bookingDiscovery.quote;
    prepareCheckout: typeof TeamTableBookingRoute;
    status: typeof OrderStatusRoute;
    addInvitees: typeof TeamTableInviteeForm;
  };
  reservations: {
    listOwn: typeof ReservationsListRoute;
    listInvited: typeof ReservationsListRoute;
    establishment: typeof OrderStatusRoute;
    status: typeof OrderStatusRoute;
    access: typeof ReservationAccessRoute;
    paymentPage: typeof OrderStatusRoute;
    retryPayment: typeof OrderStatusRoute;
    withdrawalQuote: typeof WithdrawalRoute;
    withdraw: typeof WithdrawalRoute;
    addInvitees: typeof OrderPeopleSection | typeof TeamTableInviteeForm;
    resendInvitation: typeof OrderPeopleSection;
    invoice: typeof InvoicesRoute;
    postOrderInvoice: OrderControlBindings["postOrderInvoice"];
    invoiceState: typeof OrderStatusRoute;
    calendar: OrderControlBindings["calendar"];
  };
};
