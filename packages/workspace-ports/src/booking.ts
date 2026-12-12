import type { BrowserActions } from "./handoffs";

const read = (path: `/${string}`, instruction: string) =>
  ({
    path,
    instruction,
    scope: "reservations:read",
  }) as const;

const create = (path: `/${string}`, instruction: string) =>
  ({
    path,
    instruction,
    scope: "reservations:create",
  }) as const;

/**
 * Browser destinations for customer booking operations. These actions only
 * navigate. The customer reviews details and confirms any consequential
 * change on the authenticated Workspace website.
 */
export const bookingHandoffs = {
  booking: {
    meetingRoomStartTimes: read(
      "/reservation/meeting-room",
      "Choose the meeting-room date and duration on the Workspace website, then review the available start times."
    ),
    meetingRoomUnavailableDates: read(
      "/reservation/meeting-room",
      "Review meeting-room availability on the Workspace website."
    ),
    legalDocuments: read(
      "/reservation/cowork",
      "Open a booking checkout on the Workspace website to review the current legal documents before you agree."
    ),
    prepareCheckout: create(
      "/reservation/cowork",
      "Choose a booking on the Workspace website and review the hold and checkout details."
    ),
    applyDiscountCode: create(
      "/reservation/cowork",
      "Continue your booking checkout on the Workspace website to enter a discount code and review the resulting price."
    ),
    clearDiscountCode: create(
      "/reservation/cowork",
      "Continue your booking checkout on the Workspace website to remove a discount code and review the resulting price."
    ),
    acceptPriceChange: create(
      "/reservation/cowork",
      "Review the updated booking price on the Workspace website and confirm whether you accept it."
    ),
    choosePaymentMethod: create(
      "/pricing",
      "Choose your booking, then review the payment methods available at checkout on the website."
    ),
    submitCheckout: create(
      "/reservation/cowork",
      "Review the booking details, current price and terms on the Workspace website before submitting."
    ),
    continuePayment: read(
      "/account",
      "Sign in, open the pending reservation, and continue payment if its status allows it."
    ),
    paymentState: read(
      "/account",
      "Sign in and check the latest payment status for the reservation."
    ),
    paymentReturn: read(
      "/account",
      "Return to the reservation status page and confirm the payment result."
    ),
    refreshStatus: read(
      "/account",
      "Sign in and refresh the reservation status to confirm payment and fulfillment."
    ),
    calendarLimitations: read(
      "/reservation/cowork",
      "Review the current booking calendar on the Workspace website."
    ),
    activeReservations: read(
      "/account",
      "Sign in to review your reservations and their current status."
    ),
    faqOccupancy: read(
      "/reservation/cowork",
      "Open the booking page and review the availability information shown there."
    ),
    officeSeatCapacity: read(
      "/reservation/office",
      "Choose office dates on the Workspace website to review available seats."
    ),
    calendarDiscounts: read(
      "/reservation/cowork",
      "Open the current booking offer on the Workspace website to review available discounts."
    ),
    previewDiscountCode: create(
      "/reservation/cowork",
      "Continue the booking checkout on the Workspace website to review a discount code and its effect on the price."
    ),
    webQuote: read(
      "/reservation/cowork",
      "Choose the booking details on the Workspace website to review a current price quote."
    ),
  },
  teamTable: {
    offerings: read(
      "/reservation/table",
      "Review the Team Table capacities and prices on the Workspace website."
    ),
    availability: read(
      "/reservation/table",
      "Choose a date and capacity on the Workspace website to review Team Table availability."
    ),
    slots: read(
      "/reservation/table",
      "Choose a date and capacity on the Workspace website to review available Team Table times."
    ),
    quote: read(
      "/reservation/table",
      "Choose Team Table details on the Workspace website to review the current price."
    ),
    prepareCheckout: create(
      "/reservation/table",
      "Choose a Team Table date and time on the Workspace website, then review checkout details."
    ),
    status: read(
      "/account",
      "Sign in, open the Team Table reservation, and check its status."
    ),
    addInvitees: create(
      "/account",
      "Sign in, open the eligible Team Table reservation, and add invitees before its deadline."
    ),
  },
  reservations: {
    listOwn: read(
      "/account",
      "Sign in to review the reservations on your account."
    ),
    listInvited: read(
      "/app/reservations",
      "Open the Workspace app's Reservations tab to review bookings you were invited to. Sign in if prompted."
    ),
    establishment: read(
      "/account",
      "Open your reservation on the Workspace website to review its location and map details."
    ),
    status: read(
      "/account",
      "Sign in and open the reservation to review its latest status."
    ),
    access: read(
      "/account",
      "Sign in and open the reservation to review any available access details privately."
    ),
    paymentPage: read(
      "/account",
      "Sign in and open the pending reservation to continue payment if its page is still available."
    ),
    retryPayment: read(
      "/account",
      "Sign in and open the reservation to retry payment if its current status allows it."
    ),
    withdrawalQuote: read(
      "/account",
      "Sign in and open the reservation to review whether statutory withdrawal is available and what refund it would provide."
    ),
    withdraw: create(
      "/account",
      "Sign in, review the reservation and refund statement, then confirm withdrawal on the Workspace website."
    ),
    addInvitees: create(
      "/account",
      "Sign in, open the eligible reservation, and review invitee details before adding them."
    ),
    resendInvitation: create(
      "/account",
      "Sign in and open the reservation to resend an eligible invitation."
    ),
    invoice: read(
      "/account",
      "Sign in and open the reservation to review or download its issued invoice."
    ),
    postOrderInvoice: read(
      "/app/reservations",
      "Sign in, open the eligible reservation and choose Manage invoice. If the app does not open it, use the private invoice link in your booking email."
    ),
    invoiceState: read(
      "/app/reservations",
      "Open the reservation to check its invoice status. If the app does not open invoice management, use the private invoice link in your booking email."
    ),
    calendar: read(
      "/account",
      "Open your confirmed reservation on the website or in the app to download or share its calendar event."
    ),
  },
} as const satisfies BrowserActions;

export type BookingPort = {
  readonly [Capability in keyof typeof bookingHandoffs]: keyof (typeof bookingHandoffs)[Capability] &
    string;
};

export type BookingOperation = BookingPort[keyof BookingPort];
