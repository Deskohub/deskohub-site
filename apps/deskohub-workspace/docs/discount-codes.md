# Workspace discounts

## Discount definitions

Every discount defines one customer benefit:

- a positive percentage reduction or a positive fixed-money reduction;
- a complete customer-facing label in every supported language; and
- one or more eligible products: a whole family (cowork, meeting room, office, Entry pack, or Unlimited membership), a single current cowork offer (Open Space or Reserved Desk), or a single pass offer.

A whole-cowork target covers every cowork offer, including historical tiers in stored reservations; existing whole-cowork discounts keep that meaning. A single-offer target covers only that offer. One discount either targets the whole cowork family or lists individual cowork offers, never both.

Pass targets follow the same pattern. The Entry pack family covers every Entry pack, and a single Entry pack offer is one tier and size, such as Open Space with 10 entries. The Unlimited membership family covers every Unlimited membership, and a single Unlimited membership offer is one tier. One discount either targets a pass family or lists that family's offers, never both. Cowork targets never cover a pass, and pass targets never cover a reservation. A pass discount reduces the pass price, not the Unlimited coffee add-on. A visit paid with an Entry pack gets no discount. [Cowork passes](passes.md)

Discounts and Calendar sales can target the whole Team Table family. The per-person booking charge counts toward the discountable subtotal. [Team Table reservation product](reservation-products.md#team-table)

The label shown to a customer is preserved with the completed checkout so later wording changes cannot rewrite history. A missing or blank required translation makes that discount unavailable; labels never fall back from one language to another.

Several sales or codes may share the same benefit definition while keeping their own schedules, audiences, and usage limits.

## Automatic sales

An automatic sale separates its schedule from its benefit. The business calendar owns when the sale is active, while the discount definition owns the customer label, adjustment, and eligible products. The calendar title is for operators and is never used as customer copy.

Sale timing uses whole Prague calendar days with an exclusive end: a sale runs from the start of its first day until the start of the day after its last day. Cancelling or removing the scheduled occurrence stops the sale. A malformed occurrence or missing benefit suppresses only that sale; other valid discounts continue to work.

A sale applies to a reservation only when both of these hold:

- the reservation is booked while the sale runs; and
- the reservation's last service date is no later than the sale's last day.

For a cowork reservation the last service date is its reserved date. For an office reservation it is the final reserved day. For a meeting-room reservation it is the Prague date on which the booking ends: an hourly booking that runs past midnight ends on the next day, while one ending exactly at midnight still belongs to its start date. A pass has one service date: the Prague purchase date of an Entry pack, or the first day of an Unlimited membership. Service dates before or during the sale qualify. A reservation whose last service date falls after the sale's last day gets no sale at all, even when it is booked during the sale and some of its days fall inside the sale. The sale is never split across the days of one reservation.

For Team Table, the last service date is the last Prague date included in the booked interval. A booking ending at midnight counts through the previous date.

The booking moment is when the customer submits the reservation and its price is locked. Later checks in the same checkout judge the sale at that moment rather than at the current time, including accepting an updated summary, entering a code, and starting payment. A customer who submitted before the sale ended therefore keeps the sale through payment. Editing or resubmitting the reservation books it again. If the sale has ended by then, checkout shows an updated summary without it for acceptance.

Overlapping valid sales may all participate in pricing. The home-page banner is intentionally narrower: it appears only when exactly one active sale can be advertised unambiguously.

## Discount codes

Codes use uppercase ASCII letters, digits, underscores, and hyphens and contain between 3 and 64 characters. An ordinary discount code owns:

- whether it is enabled;
- an optional inclusive start and exclusive end;
- an optional service-date range;
- an optional positive global-use limit; and
- an optional positive per-customer-use limit; and
- an optional customer allowlist.

The service-date range limits which reservations the code covers. It is a first and a last Prague calendar date, and a reservation qualifies when its start date falls on either date or between them, so a one-day range names the same date twice. A cowork reservation starts on its reserved date, an office reservation on its first reserved day, and a meeting-room reservation on the Prague date its booking starts. An Entry pack starts on its Prague purchase date and an Unlimited membership on its first day. Only the start date counts: an overnight booking or a multi-day office stay qualifies by its first day, whatever its later days are. A code without a range covers every reservation date. The range has both dates or neither, and the last date is never before the first. It is separate from the code's validity window, which governs when the code can be entered and redeemed. A code must satisfy both. Vouchers never have a service-date range.

For Team Table, the range uses the Prague date on which the booking starts.

Checkout checks the code's current range wherever it checks the code: the anonymous preview from the reservation URL, the order summary, code entry, and final payment admission. A code whose range was changed after the customer saw it is handled like any other change to a shown discount: checkout presents an updated summary for acceptance.

Omitting either use limit makes that dimension unlimited. Existing codes with a finite global limit retain one use per customer; existing globally unlimited codes remain unlimited per customer. An empty customer allowlist means the code is open to every customer; adding the first customer makes it restricted.

## Vouchers

A voucher is a promotional credit entity, not a discount code and not a product that customers can buy. It owns positive issued credit and has no discount definition. Vouchers and discount codes share only the promotion-code namespace, syntax, enablement, validity window, and optional customer allowlist so one entered value can never resolve ambiguously.

A voucher has no use-count limit or per-customer redemption limit, applies to every product family, and may be reused while matching-currency credit remains. Checkout applies at most the smaller of the remaining credit and the current discountable subtotal and shows the localized generic label “Voucher”.

Available credit is the issued value minus reserved and redeemed applications. Entering a voucher does not reserve credit. Final payment admission locks and rechecks it; a failed, cancelled, or expired payment releases its reservation, while a paid claim consumes the exact applied amount. Only a full withdrawal from the paid booking or pass gives a used code or the voucher credit back; a partial withdrawal, a refund or a cancellation by staff doesn't. Concurrent checkouts can therefore never spend more than the issued value.

Disabling a discount code or voucher is preferred to deleting it when historical applications or redemptions exist. A discount cannot be deleted while a discount code uses it. It also cannot be deleted while an active or paused automated campaign, or one still finishing runs, sends an email that issues codes from it; archive the campaign, or activate a version whose email doesn't use the discount, and let its runs end first. Removing every customer from an allowlist makes the promotion unrestricted again, so that change must be deliberate.

Administration exposes discount codes and vouchers as separate resources. Both the Admin UI and `dhw` support creating, inspecting, replacing, disabling, changing validity and audience, and deleting unused vouchers. Issued credit cannot be reduced below reserved and redeemed value, and its currency or exponent cannot change after any credit has been reserved or spent.

## Customer experience

Automatic discounts shown on the reservation page are affirmed again when the order summary is created. Customer-specific discounts may first appear after the customer is identified.

An ordinary discount code supplied through the reservation URL's `discountCode` query parameter is normalized with the ordinary code rules and then provisionally advertised like an automatic sale. The anonymous preview checks the code's public configuration, service-date range, product eligibility, and global capacity; after reservation submission, checkout performs the complete customer, audience, and usage validation before creating the order summary. Vouchers are never advertised from reservation URLs. Codes may still be entered deliberately on the order summary.

The intended code and the applied code are kept distinct. A code that is eligible may apply automatically; a code that is unknown or unavailable to the identified customer stays in the code input on the payment page for ordinary retry or correction and is never shown as applied. When checkout restores signed state, the intended code recorded in that state takes precedence over a fresh URL parameter. Navigating back, refreshing the price, or editing the reservation keeps the intended code, and checkout revalidates it at the existing summary boundaries.

Once shown, a discount cannot disappear, change, or be replaced silently. Checkout presents an updated summary for acceptance before payment begins. A code error does not prevent the customer from paying the prior valid summary without that code.

When a code cannot be checked, for example during an outage, checkout asks the customer to try again and never says the code is unavailable. It does not say whether the code exists. The price does not change, and the code stays in the input once checkout has an answer or an error from the service it asked. If the check runs out of time without either, after about 55 seconds, checkout still asks the customer to try again, but they may have to type the code again. If the reservation itself cannot be checked, the payment page offers the same link again and takes no payment until the reservation is confirmed; it never calls the link expired. While a payment for the order is in progress, checkout says so instead.

The customer may remove an entered code before paying. Checkout prices the order again without it, and the customer accepts the updated summary before payment begins. The other shown discounts stay, each confirmed again, and removal also forgets the intended code, so editing the reservation does not bring it back. A code that was entered but never applied can be removed the same way, without a new price. Removing a code is refused once a payment has started or the reservation hold has ended.

Any change a customer makes to a pass from the payment page, such as another pass, start date or holder, or turning automatic renewal on or off, starts a new order, and the entered code goes with it. The new order takes the code as if the customer had typed it: a valid code is in the price they see before paying. If the code no longer applies or can't be checked, the payment page keeps it in the input, says why it isn't in the price, and lets the customer try again. This also holds after signing in on the way or reloading the page. The app doesn't carry the code to a changed Entry pack yet: the price shown is without it, no message says so, and the customer can enter it again. A code the customer removed stays removed, and a code never moves to another customer's order. The customer pays a changed price only after seeing it and agreeing to the terms again.

Entering or removing a code never extends or restarts the reservation hold. The time left to pay always counts down to the moment the hold was created to end.

The customer can remove an entered code from the order summary. Removing it also drops the intended code, so it is not entered again. When the code was part of the price, checkout shows the updated summary, which the customer accepts before paying. A referral benefit is not an entered code and stays. Entering or removing a code never extends or restarts the reservation hold.

A bounded discount may show a localized expiry countdown near the end of its active period. Automatic sales use a 24-hour countdown window; bounded codes use a one-hour window. The presentation depends on the declared expiry, not on how the discount was sourced. An automatic sale's countdown and home-page banner both end when its booking window closes, which is the last moment a reservation can be submitted at the sale price.

## Usage evidence

Accepted discounts are snapshotted with their resolved label and applied amount. Ordinary-code capacity and voucher credit both include reserved and redeemed claims; a released claim consumes neither but remains part of operational history.

Application and redemption evidence is immutable. Corrections require a reviewed repair process and must never be achieved by editing completed customer history in place.
