/**
 * Customer booking and reservation use cases with every interactive
 * transport that currently serves them. A local action such as calendar
 * export has no transport and therefore needs no transport entry here.
 */
export type BookingJourneys = {
  "customer.booking.meetingRoomStartTimes":
    | "booking.getMeetingRoomStartTimes"
    | "ReservationAvailability.meetingStartTimes";
  "customer.booking.meetingRoomUnavailableDates":
    | "booking.getMeetingRoomUnavailableDates"
    | "ReservationAvailability.meetingDates";
  "customer.booking.legalDocuments": "booking.listLegalDocuments";
  "customer.booking.prepareCheckout":
    | "Checkout.preparePayState"
    | "booking.createCheckout";
  "customer.booking.applyDiscountCode":
    | "Checkout.applyDiscountCode"
    | "booking.applyCheckoutDiscountCode";
  "customer.booking.clearDiscountCode":
    | "Checkout.clearDiscountCode"
    | "booking.clearCheckoutDiscountCode";
  "customer.booking.acceptPriceChange": "booking.acceptCheckoutPriceChange";
  "customer.booking.submitCheckout":
    | "Checkout.submitReservation"
    | "booking.submitCheckout";
  "customer.booking.continuePayment": "Checkout.continueReservationPayment";
  "customer.booking.paymentState": "Checkout.openPayState";
  "customer.booking.paymentReturn": "Checkout.paymentReturnDestination";
  "customer.booking.refreshStatus":
    | "Checkout.refreshReservationStatus"
    | "Checkout.statusPage";
  "customer.booking.calendarLimitations": "ReservationAvailability.calendarLimitations";
  "customer.booking.officeSeatCapacity": "ReservationAvailability.officeSeatCapacity";
  "customer.booking.calendarDiscounts":
    | "ReservationPricing.calendarDiscounts"
    | "ReservationPricing.calendarSales"
    | "ReservationPricing.calendarDefinitions"
    | "ReservationPricing.advertisedPrices";
  "customer.booking.previewDiscountCode": "ReservationPricing.previewCode";
  "customer.booking.webQuote": "WebMcp.prepareQuote";
  "customer.teamTable.offerings": "teamTable.listOfferings";
  "customer.teamTable.availability":
    | "teamTable.getAvailability"
    | "ReservationAvailability.tables";
  "customer.teamTable.slots":
    | "teamTable.getSlots"
    | "ReservationAvailability.tableSlots";
  "customer.teamTable.quote": "teamTable.getQuote";
  "customer.teamTable.prepareCheckout": "teamTable.createCheckout";
  "customer.teamTable.status": "teamTable.getStatus";
  "customer.teamTable.addInvitees": "teamTable.addInvitees";
  "customer.reservations.listOwn": "reservations.listReservations";
  "customer.reservations.listInvited": "reservations.listInvitedReservations";
  "customer.reservations.establishment": "reservations.getEstablishment";
  "customer.reservations.status": "reservations.getReservationStatus";
  "customer.reservations.access":
    | "reservations.getReservationAccess"
    | "ReservationAccess.state";
  "customer.reservations.paymentPage":
    | "reservations.reopenPaymentPage"
    | "Checkout.reopenPaymentPage"
    | "Checkout.reissuePayState";
  "customer.reservations.retryPayment":
    | "reservations.retryPayment"
    | "Checkout.preparePaymentRetry";
  "customer.reservations.withdrawalQuote":
    | "reservations.getWithdrawalQuote"
    | "Withdrawals.quote";
  "customer.reservations.withdraw":
    | "reservations.withdrawFromReservation"
    | "Withdrawals.record";
  "customer.reservations.addInvitees": "ReservationInvitees.add";
  "customer.reservations.resendInvitation":
    | "reservations.resendInvitation"
    | "ReservationInvitees.resend";
  "customer.reservations.invoice": "reservations.getReservationInvoice";
  "customer.reservations.postOrderInvoice":
    | "ReservationInvoice.manage"
    | "reservations.getPostOrderInvoiceLink";
  "customer.reservations.invoiceState": "ReservationInvoice.state";
};
