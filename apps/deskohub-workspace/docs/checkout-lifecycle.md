# Workspace checkout lifecycle

## Purpose

Checkout turns a customer's selected Workspace product into a temporary reservation, an accepted price, a completed payment when money is due, and a fulfilled reservation. The lifecycle must remain understandable and recoverable when a customer navigates back, retries, abandons payment, or an external service is temporarily unavailable.

## Ownership

- The reservation system owns current customer and booking facts.
- The payment provider owns external payment processing facts.
- Workspace owns the customer's checkout journey, accepted price, local payment and fulfillment status, legal evidence, and recovery decisions.
- Workspace must not become a duplicate customer profile, reservation store, payment-instrument archive, or raw provider-event archive.

## Orders

An order is the commitment a customer makes at one checkout. Its payment attempts, the legal evidence accepted for its payment, and the accounting source facts of each attempt belong to the order. An order is a reservation order or a pass purchase. A reservation order commits to one reservation and shares that reservation's identity, so the order and its reservation are named by the same ID. A pass purchase commits to one Entry pack or Unlimited membership, and customers can buy one only while passes are released. [Cowork passes](passes.md) The status and access pages are addressed by order ID and serve the page for the order's kind.

## Accounts and reservation steps

Every reservation is made by a signed-in customer account with a verified email. There is no guest checkout. The account that submits a reservation is its author. The reservation's customer is the person it is for: the account's own customer, or someone else the account books for.

A reservation page has two steps before payment:

1. **Choose your space.** Product, date and time, seats, and add-ons.
2. **Contact details.** A summary of the selection with a way back to change it, who the reservation is for, business use and invoice options, the privacy notice, and marketing consent.

Payment follows. Access information shows after booking and is not a checkout step.

What the contact step asks depends on the visitor:

- **Signed out.** The visitor enters name, email, and phone, plus billing options. Continuing sends a verification email to that address and asks the visitor to verify it. The email carries a sign-in link, and a 6-digit code as well when sign-in codes are enabled. "Already a customer? Sign in" opens sign-in instead. The typed details travel sealed with the sign-in and come back with it for 30 minutes. Verifying signs the visitor in, saves their profile, which creates or links their customer record with any typed business and invoice billing, and continues to payment.
- **Verified email that already has a profile.** The saved profile wins over the typed details. The page books as that profile, says so, and offers the typed details without the email for booking someone else.
- **Signed in without a profile.** The same form, with the email fixed to the account's email. Name and phone are required. Continuing creates the profile, with billing, and continues to payment.
- **Signed in with a profile.** The page books as the account's own customer ("Booking as"). "Book for someone else" asks for that person's name, email, the email again (the two must match), and phone.
- **Account unavailable.** If the account can't be read, the step shows an error and a retry instead of a form.

For a private office, each person coming takes one seat. The booking contact can attend and can add other people by email up to the office's capacity. The contact keeps the reservation and payment responsibilities even if they choose not to attend. At least one person must attend. A paid booking keeps its people list. The booker can resend an invitation or contact staff to request a change.

Invited people receive a personal link to the office's access page. They share the reservation's door code and never receive it in the email. The invitation grants access to the office's information and door code. A cancellation, by staff or through the customer's withdrawal, is announced to each invited person whose invitation was sent or may have been sent. Someone whose invitation never went out hears nothing. When staff restore the booking, the people who were told get an update, and anyone who wasn't gets their first invitation if the booking hasn't ended. After the customer withdraws, no other update is sent.

For a Team Table, the booking contact says whether they attend and lists everyone else who is coming. Each person takes one paid seat, and a party is at least two people. A guest is listed either with an email address, which sends them an invitation, or without one. Each invitee receives a personal link to the access page, which names the assigned table and shows the shared door code and exact access span. Invitees hear of a cancellation or a staff restoration under the same rules as people invited to a private office. [Team Table reservation product](reservation-products.md#team-table)

## Price acceptance

Checkout has three customer commitments:

1. The reservation page advertises a price for the selected product.
2. Reservation submission produces the authoritative order summary the customer reviews.
3. Order submission freshly confirms that the accepted summary is still payable before payment starts.

The advertised price includes only adjustments that can be discovered without identifying the customer. Customer-specific pricing may first appear on the order summary after the customer has been identified. Once any discount has appeared on the summary, it becomes part of the accepted price and must be freshly confirmed like every other adjustment.

A newly available automatic discount is not added retrospectively to an existing checkout. A discount that disappears or changes produces an updated summary and asks the customer to accept the price again. No payment begins until the payable amount exactly matches the last summary the customer reviewed.

A discount counts as gone only when the service that offers it answers in full and no longer includes it. When that service is temporarily unavailable or answers only partly, Workspace can neither confirm nor remove a discount the customer has already seen. It never applies such a discount unconfirmed, and it never silently drops it from the price. The customer keeps the price they were shown and is asked to try again; checkout does not change the summary or start a payment until the discount can be confirmed or is confirmed gone.

When a discount cannot be checked before a price is first shown, every product stays on offer without that discount on the website, in the app and to AI assistants. The customer pays no more than the price shown, even if the discount can be checked again before payment.

Zero-priced components may appear in the order summary without changing the price. They remain part of the reserved product even though they do not affect the advertised amount.

## Discount codes

An ordinary code in a reservation URL's `discountCode` query parameter is provisionally included in the advertised price. The anonymous preview excludes vouchers and cannot establish customer-specific eligibility. Reservation submission performs the complete validation after identifying the customer. A code that fails this validation remains in the code input on the payment page for ordinary retry or correction and is never represented as applied; checkout presents the updated summary without it for acceptance.

Entering a discount code on the order summary remains an independent action:

- An invalid or unavailable code is shown as a field error and leaves the existing summary payable.
- An accepted code produces a new summary for review; it does not start payment or consume the code yet.
- Capacity is reserved only when the customer proceeds with the accepted summary.
- A successful payment permanently redeems the claim. A failed, cancelled, or expired payment releases it.
- If the code or another displayed discount can no longer be honored, checkout returns an updated summary before any payment session is created.
- If a displayed discount cannot be confirmed right now, the code is not applied and the existing summary stays payable.

Voucher codes follow the same customer flow but resolve to their current stored credit rather than a discount definition. Code entry only quotes that credit. Final payment admission locks and reserves the exact applied amount; terminal failure releases it, and successful payment consumes it permanently.

## Reservation links

The meeting-room reservation page accepts prefill parameters in its URL in every supported locale:

- `name`, `email`, and `phone` prefill the contact step. For a signed-in customer with a saved profile, they prefill booking for someone else.
- `startDateTime` is a local start in `YYYY-MM-DDTHH:mm` form, interpreted in the Workspace timezone (Europe/Prague). Only whole hours are accepted.
- `duration` accepts `hour:1`, `hour:4`, or `day:1`.
- `discountCode` carries an ordinary discount code.

Browsers percent-encode query values, so a leading `+` in a phone number must be sent as `%2B`; a literal `+` decodes as a space.

Each field is decoded on its own. An empty, malformed, or daylight-saving-invalid start, a start whose interval has already ended, or an unsupported duration falls back to the fresh default for that field alone; valid sibling parameters still apply. When no start is given, the page chooses the earliest whole-hour start for the chosen duration, which may be an interval that has already begun. A linked start that has already begun stays selected while its interval has not ended. This choice is not an availability guarantee; only submission checks availability.

A signed checkout-restoration link takes precedence over the public contact and `discountCode` parameters. Selection parameters beside it are the customer's own edits after returning from the order summary (the order summary links back with the restoration alone), so they replace the restored selection; the restored checkout, its hold replacement, contact details, and discount still apply. When the restored checkout has ended, the page uses its fresh defaults and does not carry the public parameters forward. A reservation link never opts the customer into marketing consent or legal acceptance.

Example with synthetic, deliberately non-working values (`example.invalid`, `EXAMPLE_CODE`):

```
/{locale}/reservation/meeting-room?name=Example&email=customer%40example.invalid&phone=%2B420123456789&startDateTime=2099-08-12T10%3A00&duration=hour%3A1&discountCode=EXAMPLE_CODE
```

The office reservation page accepts these parameters:

- `startsOn` is the first reserved day in `YYYY-MM-DD` form, in the Workspace timezone. It must fall inside the office booking window, from today through the last bookable day one month ahead. A malformed date, or one outside the window, opens the page on today.
- `dayCount` is the number of whole days. A count that doesn't fit the booking window from the start date falls back to the default.
- `seats` is the number of seats. A count above the office capacity falls back to the default.
- `discountCode` carries an ordinary discount code.

The page shows the price and availability for the linked start date. A linked date that is fully booked stays selected and is marked unavailable, so the customer can pick another day. Office links never prefill contact details.

```
/{locale}/reservation/office?startsOn=2099-08-12&dayCount=3&seats=2&discountCode=EXAMPLE_CODE
```

### The page keeps the selection in its URL

As the customer changes a selection, each reservation page writes it back to its URL with the same parameters a link uses:

- cowork: `entryTier`, `date`, `coffee`, `monitorOption` (`none` when the customer turns an optional workstation off, so the customer's last reservation doesn't turn it back on), and `workstationOrigin=auto-added` while the workstation is one the page added itself because the day has only workstation desks left
- meeting room: `startDateTime`, `duration`
- office: `startsOn`, `dayCount`, `seats` (the day count only once it's a valid count)

Reloading the page, or opening a copy of its URL, restores the same selection, including after returning from the order summary to edit it. A workstation the page added itself is removed again when the customer moves to a day that doesn't require one, also after a reload or a sign-in; one the customer chose stays. The update replaces the current browser history entry, so Back still leaves the page in one step. The page never writes `name`, `email`, `phone`, or `customer` to the URL, so contact details don't reach browser history or analytics; these parameters in an incoming link are still read and left as they arrived. Every other parameter, such as `discountCode`, also stays as it arrived.

The contact step adds `step=contact` to the URL, so a reload stays on it; without it the page opens on choosing the space. Details typed by a signed-out visitor come back from sign-in in one sealed `contact` parameter that only this checkout can read and that expires after 30 minutes.

## Reservation holds and edits

Reservation submission creates a temporary hold before payment. Repeating the same immediate submission is idempotent and must not create duplicate holds.

The confirmation and access link go only to the reservation email, so submission rejects an email typed for someone else whose domain provably cannot receive mail (it does not exist, declares that it accepts no mail, or publishes neither a mail server nor an address) before any customer, hold, or payment is created, and asks the customer to correct it. A lookup that cannot reach a definite answer does not block the booking. The account's own email is verified at sign-in and is not rechecked.

Returning from the order summary to edit a reservation replaces the previous unpaid hold rather than mutating or transferring it. Availability may show the capacity that will be freed by that customer's replaceable hold, but final submission must cancel the old hold and perform the ordinary full availability check before creating the replacement.

An existing reservation with a pending or completed payment is never silently cancelled or reused by a new form submission. The new submission starts a separate checkout journey.

Every unpaid hold has its own expiry. Expired or abandoned holds are cancelled, with periodic recovery for work that was delayed or failed. Workspace cancels an expired hold only while Dotypos still has it as a new, unconfirmed booking; a hold Dotypos has meanwhile confirmed or otherwise changed is never cancelled automatically and is left for an operator. A cancellation problem remains visible for operator recovery and must not be presented as a completed cancellation. Only one workflow releases an order's hold at a time: while one is cancelling it, no other takes the cancellation over unless the first has been silent for ten minutes, and the first then can no longer record an outcome. Hold cleanup and late-payment recovery for the same order never run at once. A scheduled cleanup cancels only the hold it was scheduled for; once the order holds a newer hold or deadline, the old cleanup does nothing.

Dotypos can create a booking and fail to tell Workspace. The customer's next try then takes over that booking instead of making a second one, and if the customer leaves, cleanup finds and cancels it. Workspace recognises it by the order number in its note, and only while it is a single booking that nobody has changed since it was made. If staff changed, moved or confirmed it, or several bookings carry the number, Workspace leaves it to staff and books the customer's next try separately. Because such a booking can also appear late, cleanup keeps looking for a day.

Nexi does not publish an expiry guarantee for the current card payment page. Once Nexi has accepted a payment-page order, Workspace therefore keeps the reservation held for a 30-minute local abandonment window. At the end of that window, Workspace may expire and cancel the reservation only after a fresh Nexi lookup reports no operations and no authorized or captured amount. Any provider operation keeps the reservation held for payment reconciliation or operator attention.

A payment the customer started but never finished at the bank keeps the reservation for 24 hours. The next daily cleanup after that asks Nexi again and, if the bank has still neither confirmed nor refused the payment and no money is authorized or captured, expires the payment and releases the reservation. If the bank confirms the payment later, Workspace refunds it and never books the reservation again. A reservation is never released this way when Nexi reports money authorized or captured, or a payment state Workspace doesn't recognise. It stays held, and its page in the administration says that the payment needs review.

Meeting-room checkout remains eligible after its start time while its exclusive end has not passed. A customer may not begin a new payment after the reserved period has ended.

After fulfillment, "Book again" may carry only the reusable product shape into a fresh reservation. It never carries the old date or time, customer or invoice details, accepted price, discount, payment state, provider identifiers, or access data. If Workspace cannot recover a trustworthy product shape, the action starts a generic new reservation for that family.

After a payment fails, is cancelled, or expires, the status page offers "Try payment again" on the same order, and the app offers the same. The order keeps its details: the reservation, the contact, the invoice details and any discount or referral code it was priced with. The customer confirms the terms again before the new payment, and those terms are recorded for that payment. An expired payment qualifies like a cancelled one: Workspace expires a payment only after Nexi reports no activity on it, so nothing of it can still be charged that a cancelled payment couldn't. The one exception is a payment left unfinished at the bank, whose reservation Workspace released after 24 hours. That order can't be paid again, and Workspace doesn't ask Nexi about it, because Nexi may show the payment as open for good. Money that arrives on it later is only refunded, and the customer is told to start a new reservation.

Before any other retry starts, Workspace asks Nexi about the earlier payment. Only a payment that Nexi shows as refused or abandoned, with nothing authorized or captured, can be retried; while Nexi shows a payment under way, a captured or voided amount, or anything Workspace doesn't recognise, no new payment starts and the customer is told that the earlier payment may still go through and to check again before paying. When Nexi can't be asked, the customer is asked to try again shortly. The retry keeps the order's hold while it still lasts, or releases the order's own expired hold and books the same reservation again through the ordinary availability check and table assignment. It does the same when Workspace already released that expired hold. If the spot is no longer free, nothing is booked and the customer is told so. A reservation an operator cancelled, one the customer replaced with a newer submission, and one whose cancellation cause is unknown are never booked again this way.

A retry is priced at the moment it is prepared, as a new submission would be. A sale that ended, a discount that changed, or a code that no longer applies shows as a changed price the customer accepts before paying; the price never changes silently. A code that still applies is kept on the order.

Retrying in place is not possible when the order is paid, its payment is still open or under way, a late payment of it is being reconciled, another reservation in the same checkout replaced it, its reservation was cancelled for another reason or has ended, its spot was taken after its hold was released, it could be paid by QR as well as by card, its reservation was released after its payment was left unfinished at the bank, its Entry pack can no longer cover it, or its details can no longer be rebuilt from the records that hold them. The order is read again when it changed while the retry was prepared, so the customer is told what is true now. When the order is paid, is being paid or received a late payment, the customer is told not to pay again and gets no way to book anew from that message. Otherwise the customer is told why and gets "Try again", which reopens the same family's reservation page with the original selection, including its date or time, for a fresh checkout. That link carries no customer or invoice details, accepted price, discount, payment state, provider identifiers, or access data, and the reservation page checks availability and price again. If Workspace cannot recover the selection, the action opens that family's reservation page without one.

An order has at most one payment in progress. Paying again always goes through "Try payment again": a payment page from before the payment ended, or from an earlier retry, no longer starts a payment. Two submissions of the same retry start at most one payment, and the terms accepted for it are recorded once. From the moment a retry is prepared, a payment that still arrives on an earlier payment page is refunded and never affects the retried booking. Nexi offers no way to close an unpaid payment page, so that refund is the protection against paying twice.

## Payment and fulfillment

A positive payable amount uses the external payment flow. Before payment, the page states the amount on its pay action and explains that payment finishes on the provider's secure page in a new tab, that the customer's bank may ask for confirmation in its app, and that the original tab then shows the reservation status. A total of exactly zero completes internally without contacting the payment provider. Both paths preserve the same accepted-price, discount-evidence, reservation, and fulfillment guarantees.

When saved payment methods are enabled, linked customers can manage cards in Billing and choose one as the signed-in author on the reservation Pay page. Disabling saved payment methods hides these controls and prevents new card enrollments, removals through Billing and saved-card payments. In-flight payments and verifications can finish, and account deletion still deactivates saved cards. A new card remains the default. Nexi handles authentication for the selected card. Sharing a reservation or its Pay link never grants access to the author's saved cards. A saved-card payment page opens only on submission and cannot be reopened from a shared link or the reservation status. After a failed or cancelled payment, the author can choose a card again on retry.

Eligible public reservations priced in CZK offer card or QR bank transfer. Starting either method opens a 30-minute payment window for the held reservation at its accepted price. The customer can switch methods during that window. For a new card, Card reopens the same hosted session. QR shows the same transfer reference. Switching keeps the original deadline, and either exposed method can settle during the window.

Workspace confirms the reservation from the first eligible payment it verifies and records. That payment redeems the accepted claims and starts confirmation and invoicing. A distinct second payment is recorded for refund through its receiving provider. A QR transfer qualifies when it reaches the configured account as a single CZK credit with the exact amount and reference. The bank's booking date is displayed separately from when Workspace observed the credit.

A positive transfer with the order’s reference but a different amount or currency goes to staff for a full refund in the currency received. It never pays for the reservation, even in part. A later exact payment can still qualify under the usual rules.

Workspace can discover a QR credit after the payment window during later QR activity. It checks whether it can still provide the accepted reservation at the accepted price. If the reservation was superseded, cancelled by an operator, or already fulfilled, staff can see the credit without reopening the hold. If the check can't tell what happened to the reservation, staff review it. Workspace never confirms a reservation under review or sends its access details, and staff can't accept the payment. The only way to close it is to cancel the reservation and return the credit. Until then it stays among the reservations that need attention. Staff issue any Fio refund manually.

Payment notifications are triggers, not sole proof. Workspace confirms the current payment facts before changing a reservation to paid. A duplicate notification must not repeat payment, redemption, confirmation, or delivery work.

A payment that settles after Workspace has expired its local attempt starts durable recovery, whether Workspace learns of it from the Nexi notification or from the customer's status page. Workspace keeps the original hold only while its reservation deadline has not passed. After that deadline the slot may already have been offered to other customers, so Workspace releases the original hold and books the exact accepted reservation and price again through the normal availability check and table assignment, as long as the interval has not ended and no newer checkout reservation exists. Successful recovery atomically re-redeems any released discount-code claim and continues normal paid fulfillment, and the customer sees the ordinary confirmed status. If no capacity or table remains, or the reservation is superseded or cannot be reconstructed, or the payment arrived on an earlier payment page after the order started a newer payment, Workspace atomically marks the paid Nexi attempt as requiring a refund, using the same refund-work state as operator cancellation. The status page then tells the customer that the payment arrived after the reservation was no longer available and will be refunded. While recovery is still running, the page says the reservation is being checked. An ambiguous provider state requires operator review; the page says the reservation must be checked manually and asks the customer to contact Deskohub through a prefilled support request. An explicit operator cancellation, with or without force, is never recovered into a booking, even when it finishes a hold release that Dotypos refused: any later provider settlement requires a refund. Cancelling settles any recovery still waiting to run as a refund at once. While a recovery is already running, Workspace refuses the cancellation and the operator tries again after the recovery ends. Nexi offers no way to close an unpaid payment page, so a payment on an earlier page is protected only by this refund: it never touches the newer payment or the hold kept for it.

After payment succeeds, Workspace confirms the reservation and sends a customer confirmation containing a protected link to the dedicated reservation access page. The email never contains the door PIN; it says when the linked page will show it. When an account booked the reservation for someone else, Workspace also sends that account its own confirmation naming who the booking is for, with the reservation details and a link to the reservation's status page. It carries no access link, invoice link, or PIN; the account's sign-in authorizes the status page. This confirmation is secondary: it never delays, fails, or changes the customer's confirmation or the reservation's fulfillment, and fulfillment retries do not repeat it. A deleted account, a reservation made before authors were recorded, and a customer's own booking get no separate confirmation. A paid reservation remains paid if confirmation is delayed or fails; the outstanding work is retried or surfaced for operator recovery.

In production, required customer delivery is complete only after delivery is confirmed. When the email provider accepts the customer send, Workspace records that send's active non-personal delivery identifier and waits for the provider's verdict instead of completing fulfillment. A delivery verdict applies only when its identifier matches the recorded one and the provider's event time is strictly newer than the outcome already recorded; older or equally timed verdicts change nothing. A strictly newer confirmation completes the waiting reservation or repairs a reservation whose only failure was that email delivery. A strictly newer delivery failure or bounce fails the waiting reservation and may reverse an already completed fulfillment to failed, so a confirmation known to be undelivered is treated as such and surfaces for recovery. Recovery of stale in-progress fulfillment never reclaims a waiting reservation. When a delivery fails or bounces, the fulfillment retry orders a fresh provider send the provider cannot collapse into the failed one; repeating that same recovery reuses one send identity until a send is accepted, and each accepted send starts a new generation for any later failure. Outside production, fulfillment completes when the provider accepts the customer send.

A booking finishes with its first completed delivery and keeps that date. When a finished booking later moves and needs new access details, Workspace sends them and the booking stays finished. The customer and staff see that new access details are on their way. If the send fails, the lock provider refuses the new door code, or the details are still not delivered ten minutes after the move, the customer is told they may not have arrived and the reservation joins the staff "Needs attention" list until they are delivered. Workspace does not retry a failed send by itself and sends staff no alert about it; the next change of the booking in Dotypos sends the details again. Undelivered new details never undo the finished booking; only a bounce of the delivery that finished it does.

The status page offers a new reservation only when the checkout holds no live paid reservation and no payment that could still settle, or as "Book again" after fulfillment. While a provider payment is still processing, the page says no new booking is needed and asks the customer to finish the payment in the provider's tab if it is still open, and offers to open the payment page again for a customer who closed it. Opening it again shows the same payment, never a new one, and is offered only while the reservation is still held for that payment and Nexi's order for the page shows no activity: no payment, refusal, or cancellation yet. Nexi closes an abandoned payment page well before the 30-minute abandonment cutoff (measured in its sandbox at about 6 to 7 minutes) and then records the cancellation, so the action disappears once Nexi has closed the page and a payment Nexi closed is reported cancelled as usual. When Nexi cannot be asked, the action is offered only within 6 minutes of the payment page's creation. The same answer is available to the app. If it is still unconfirmed at the 30-minute provider abandonment cutoff, the page asks the customer not to book again until Deskohub confirms the payment or responds, and offers a prefilled support request instead of a new checkout, because releasing the local hold does not stop the provider payment from settling later. While a paid reservation lacks a delivered confirmation, the page says the payment went through and that no new booking is needed, and it calls the reservation confirmed only after Dotypos confirms it. A confirmed reservation awaiting its delivery verdict shows the address the confirmation went to. If fulfillment or delivery is still unfinished ten minutes after payment, the page stops promising automatic completion and offers the prefilled support request used for a failed delivery. A failed or bounced delivery shows the address, when known, and makes that support request the primary action. The door PIN stays on the protected access page.

The status page authorizes a reservation's author signed in to their account, a signed-in account whose own customer the reservation is for, and the holder of the customer's emailed protected link. Submitting a reservation grants the browser no access of its own; the author's sign-in covers it. The protected access page, which shows the door PIN, authorizes the same visitors except the author: an author who booked for someone else sees the status but not the PIN. A signed-out visitor opening a status link is asked to sign in to see the reservation and returns to the status page afterwards. Anyone else not authorized sees the reservation as not found.

The Team Table status page accepts new invitees until the booking's exclusive end. The attending contact and all invitees must fit within the booked seats, not the assigned table's. Adding an invitee sends their invitation email. Once the reservation is paid and confirmed, the status page offers no removal.

The protected access page resolves the current PIN on each authorized request for a paid reservation that is confirmed both locally and by the reservation provider, from midnight in Prague on the day access starts. Before that day it says when the PIN will show, and no page, app screen, email, or API answer contains the PIN, because the lock provider cannot cancel a PIN that a customer has already seen. A reservation made for the same day shows its PIN at once. Early setup counts as access, so setup that starts before midnight shows the PIN on the earlier day. A cancelled reservation never shows a PIN. Someone who opened a valid emailed link in a browser can return to the page there until the booking ends, also when the booking is moved or extended. Each visit checks the booking again, so a cancelled booking or a removed guest loses access at once. When a browser's access has run out, the page asks the visitor to open the link in their email again. The page shows the exact reservation access span, including any selected early setup. Igloohome rounds the programmed PIN window to whole hours. Those programmed AlgoPIN bounds determine when the lock accepts the code, while the reservation access span determines when the customer may use the space.

Paid fulfillment creates and durably records a time-limited front-door AlgoPIN for the reservation period; later access-page requests reuse it. The Retrofit Lock (OE1) uses its linked Keypad (EK1) as the AlgoPIN target, so customers need only the numeric code and do not need the Igloohome app. A code lasting more than 24 hours must be used during its first 24 hours of validity to activate it. If Igloohome may have created a code but Workspace cannot prove the result, the access page withholds a code and must not automatically create another credential. An operator may retry only after using the Igloohome app over Bluetooth at the lock to remove the named credential or verify that it is absent, then explicitly confirming that cleanup. Payment redirects and fulfillment recovery remain on the separate reservation status page.

## Customer choices and legal evidence

The reservation page always explains the privacy policy. Privacy-policy acknowledgement is not treated as marketing consent.

Marketing consent is optional and belongs to the customer rather than one reservation. Checking the option grants consent; leaving it unchecked does not withdraw an earlier grant. A withdrawal is a separate deliberate action. When a customer consents again, the earlier consent and its withdrawal are kept as proof for 3 years after the withdrawal. A customer booking for themselves who already consents is not shown the option again. Booking for someone else never asks, because consent belongs to the account's own customer and the booker can't grant it for another person.

Payment uses one affirmative checkout choice to accept the current terms and operating rules. When the service begins inside the statutory withdrawal period, that same visible choice also includes the customer's express request for the service on the reserved date, within the withdrawal period, and acknowledgement that the withdrawal right ends once the service is fully provided. The terms explain that a proportionate amount may be due after partial performance.

The 14-day withdrawal period counts from the day after the contract date in Prague. The terms conclude the contract when the confirmation is delivered, so that is the Prague day the confirmation email first reached the reservation's customer, or, for a pass, the day the buyer received the purchase confirmation. For a reservation, sending new access details later never restarts the period, and while no delivery is recorded, because it is unknown, late, or bounced, the period hasn't begun and the customer can still withdraw. Under Czech Civil Code §607, if day 14 is a Saturday, Sunday, or Czech public holiday, the period runs through the end of the next Czech working day. Checkout applies the same rule from the payment submission, before any delivery is known, to decide whether to ask for early-performance consent. Pass checkout asks under the pass rules. [Pass withdrawal](passes.md#withdrawal)

A withdrawal from a reservation refunds the whole price paid unless the customer gave that consent. With it, each day or hour that has started counts as supplied and the refund is the share that hasn't, rounded up. Once every day or hour has started, nothing is left to withdraw from. A reservation without recorded consent, including one made before consents were preserved, is refunded in full within the period even after the service started. A Team Table closes at its booked start in every case. [Team Table](reservation-products.md#team-table)

An accepted withdrawal cancels the reservation, frees its place, ends its door access, and makes the refund due once. It doesn't wait to learn whether the confirmation email arrived, only for a confirmation that is being sent at that moment. A confirmation interrupted before the withdrawal is not sent afterwards. A delivery reported during or after the withdrawal changes nothing. From the moment they withdraw, the customer sees the reservation as cancelled everywhere on the website and in the app, and gets no door code for it. The same holds for the reservations a withdrawn Entry pack no longer pays for. When a step can't finish, it is retried, and staff see the reservation among those needing attention.

The paths and hashes of the terms and operating rules accepted for payment are preserved as immutable evidence of the order they were accepted for, without storing rendered legal-document copies or customer contact details alongside that evidence. When applicable, one early-performance consent fact records the combined request and acknowledgement behind the single checkout choice, without adding a new database document store. Each accepted document's evidence states which acknowledgements came with it, including none. Evidence recorded before acknowledgements were preserved leaves them unknown; Workspace never infers or backfills a consent that was not recorded.

Every new reservation declares personal or business purpose. A business reservation always includes an invoice; a personal reservation includes one only when requested. Purpose remains fixed with the reservation so later customer-profile changes cannot reclassify the transaction.

A personal customer who did not request an invoice during checkout may create one later from the protected invoice link in the reservation email. The link carries the same reservation-scoped cryptographic capability used for access-code disclosure; the order ID alone never authorizes invoice lookup or creation. The page collects a fresh billing address, delivers the immutable invoice only to the reservation email captured at payment time, and allows an existing invoice to be resent to that address without exposing it.

## Account reservation history

A signed-in customer's reservation history lists the reservations of their own customer record and the reservations they booked for other customers. A reservation booked for someone else is labelled with that customer's name. A reservation another account booked for them is labelled with that account holder's name, or as booked by a deleted account once that account is deleted. A name that cannot be read is replaced with a neutral label and never hides the reservation or the rest of the history.

## Privacy and accounting

Workspace stores only the identifiers, states, amounts, timestamps, and immutable evidence needed to operate and recover checkout. Customer contact details, free-form notes, payment-instrument data, raw provider payloads, and access codes are excluded from ordinary local checkout records.

The narrow access exception stores an issued, time-bound AlgoPIN in a dedicated credential ledger so repeated access-page requests reuse the same code without creating another one. Workspace retains the PIN and does not use its own clock to expire it, only to withhold it until the day access starts; Igloohome enforces its programmed validity at the lock. If a reservation move changes the rounded interval programmed into the PIN, the next authorized access request transparently issues and displays a replacement for the new interval. Secret codes remain excluded from email, logs, analytics, ordinary reservation records, and operator-facing payloads; safe grant state, interval, device, provider identifier, and failure metadata may be shown to operators.

Accounting evidence is the narrow exception: the accepted transaction and buyer facts may be retained in a protected, immutable snapshot for invoice eligibility. Those facts remain unavailable to unrelated product, analytics, logging, and support surfaces.

## Operator expectations

Operators must be able to distinguish a held, paid, fulfilled, expired, cancelling, cancelled, refund-required, and recovery-needed reservation in business language. A live external cancellation may be shown as an attention state when Workspace is stale, but that observation does not itself rewrite history, authorize access, or prove that Workspace completed recovery.

An authorized operator may explicitly cancel a held or confirmed reservation only while fulfillment is quiet: both an active confirmation run and a still-unresolved confirmation-email delivery block cancellation until they complete, because a pending email verdict can still change the booking's fulfillment outcome. A finished booking whose new access details are being sent can be cancelled, and Workspace then does not send them. This cancellation preserves payment and fulfillment history, atomically marks any paid Nexi attempt as requiring a refund, and does not issue the refund automatically. Operators refund in the Nexi back office. Once Nexi reports any successful refund of the payment, full or partial, Workspace records the refunded amount and time and the payment no longer needs a refund. Workspace also records a back-office refund, including the rest of a partial refund, of a payment made within the last 30 days that nobody cancelled in Workspace, usually within a day. An older payment refunded only in the back office is recorded once Workspace marks it as needing a refund, for example through an operator cancellation. Zero-total internal payments remain refund-free. The operator may separately request a localized cancellation email; email delivery occurs after cancellation and cannot roll it back.

An authorized operator may restore a cancelled reservation that was paid (or zero-total internal) and confirmed before an operator cancelled it, once that cancellation has finished and while no later reservation for the same checkout replaced it. Expired, released, and forced pending-payment cancellations are not restorable. Restoration confirms the original booking again for the same table and time; a reservation that has not ended needs that table to still be free and is never reassigned. Restoration keeps payment and refund facts as recorded. A payment already refunded, fully or partially, is not charged again, and the operator must acknowledge that refund before restoring. A payment still marked as needing a refund with no refund recorded is checked with Nexi first and then no longer needs a refund. A reservation that has not ended receives a newly issued door access code; if issuance fails, the restoration stands and the operator retries access. An ended reservation receives no new access. When a cancellation email was sent, the operator may request a localized restoration email; it is sent after restoration and cannot roll it back. If it fails, it stays owed until an operator sends it, declines it or cancels the reservation again. Restoration does not resend the paid confirmation email, and a restored reservation can be cancelled again.
