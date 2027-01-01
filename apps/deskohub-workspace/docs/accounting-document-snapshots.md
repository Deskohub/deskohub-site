# Workspace accounting documents

## Purpose

Workspace preserves the transaction facts needed to issue a trustworthy invoice without rebuilding historical prices, supplier identity, buyer identity, or reservation details from mutable current data.

## Current scope

Each payment attempt of an order receives one protected, immutable source snapshot at the same business boundary as the attempt. The snapshot exists whether or not the customer has requested an invoice, and its presence does not mean that an invoice was requested or issued.

Every terminal payment attempt retains its immutable snapshot as accounting evidence. A terminal Nexi attempt may additionally need the accepted reservation and price facts for verified late-settlement recovery. A paid snapshot cannot be rewritten or deleted. Historical payments are not reconstructed from current customer or catalog data.

The reservation experience records personal or business purpose and collects complete billing details whenever an invoice is required or requested. The encrypted source snapshot freezes that instruction, while the separate issued record remains the only proof that an invoice exists.

## Invoice requirements

An issued invoice is a separate immutable business record. It owns a unique invoice number, issue time, successful payment, completed access-code delivery, customer, reservation, and the exact document facts used for rendering.

- A successful reservation payment may have at most one valid invoice at a time. A cancelled invoice may be replaced by a new invoice with a new number, which refers to the invoice it replaces.
- An invoice may be issued only after the customer access code has been delivered. Its fulfilment date is the date of the first recorded delivery, which a later move of the booking or resend of its access details never changes, not the date for which the workspace was reserved.
- A reservation that is being cancelled or is cancelled gets no new invoice, even when its access details are reported delivered afterwards. If it is reactivated, the invoice requested at payment and not issued before is issued then.
- Repeated or concurrent issuance returns the same invoice rather than consuming another number. A retry returns the valid invoice.
- No invoice is issued for a reservation that is being cancelled or is cancelled.
- Invoice numbers use the annual `WS-FV-YYYY-NNNNNN` sequence in Prague time. Committed numbers are never reused and failed issuance does not consume a number.
- Rendering the same issued record always produces the same document even after customer, catalog, or reservation data changes.
- A rendered file is a presentation of the immutable record, not the record itself.

## Cancellation and corrective documents

An issued invoice is never changed or deleted. A payment recorded after an ad-hoc invoice was issued as unpaid is kept as a separate record beside it, and the rendered invoice shows it. Cancelling it in full issues a corrective document (credit note) that reverses the remaining invoice balance; reducing it after a partial refund or partial withdrawal issues a partial credit note that covers only the refunded or credited part while the invoice remains valid for the remaining balance. The invoice stays retained as it was issued. The supplier is not a VAT payer, so corrective documents are accounting documents rather than VAT tax documents.

- Every corrective document (full cancellation or partial credit note) has its own number in the shared annual `WS-OD-YYYY-NNNNNN` sequence in Prague time, its own issue date, an accounting event date when the triggering event happened on an earlier Prague date (automatically taken from the withdrawal submission date for customer withdrawals, or optionally supplied by staff within the invoice issue date through today in Prague time), and a reference to the number and issue date of the invoice it corrects. Committed numbers are never reused and a failed operation does not consume a number.
- A full cancellation copies the supplier, buyer, currency and items of the invoice with negated amounts (or reverses only the remaining balance when prior partial credit notes already reduced it, citing their numbers), and states in the settlement text whether the credited amount will be refunded or was already refunded on the recorded refund date (only when stored facts prove a single finished provider refund in the invoice's currency equal to this note's credited amount, with a provider-reported timestamp, no other corrective document for the same payment attempt, and—for a customer withdrawal—not earlier than withdrawal submission; never as a header date, and immutable against later refunds). A partial credit note records the credited amount, references the original invoice and any earlier partial credit notes, and leaves the invoice valid for the remaining balance. Both are rendered only from their own immutable records.
- An invoice is cancelled in full at most once, and a withdrawal or idempotent staff credit request issues at most one credit note. Repeating a cancellation or withdrawal settlement returns the existing corrective document and sends nothing again.
- Cancelling a reservation's invoice in full cancels the reservation, and cancelling or withdrawing from a reservation cancels or partially credits its valid invoice. A full customer withdrawal cancels the booking's invoice in full; a partial withdrawal with a positive refund issues a partial credit note for the refunded part. A reservation that was cancelled before invoice cancellation existed keeps its invoice valid until an operator cancels it.
- When the invoice was ever accepted for delivery to the customer, or its delivery to them is under way, the customer is emailed a notice with the corrective document attached. The internal accounting copy always receives it. A failed notice never undoes the corrective document; it can be retried, and no audience receives two accepted notices for one corrective document.
- Who initiated the correction, when, through which channel and why is recorded. Staff-initiated corrections keep the operator's login email even if the operator's account is later deleted. Customer-withdrawal corrections record the withdrawal reference without storing customer login email.
- Operators may hide a cancelled invoice from the administration list. Only cancelled invoices can be hidden. A hidden invoice remains retained and is reachable through the administration API; hiding changes nothing for the customer.
- Refunds are unaffected: a cancelled paid reservation still needs its refund, as before.

## Pass purchases

Each payment attempt of a pass purchase receives the same protected source snapshot. The purchase follows the reservation rules for purpose and billing: a business purchase always gets an invoice, and a personal purchase gets one when the buyer asks for it. The invoice bills the pass, uses the next number in the same invoice sequence, and is issued from the snapshot after payment is confirmed. A full customer withdrawal from an Entry pack or Unlimited pass cancels its issued pass invoice (and any paid add-on bookings cancelled with an Entry pack) with a full credit note, and prevents late issuance of an unissued invoice; a partial withdrawal with a positive refund issues a partial credit note for the refunded part. Operator pass cancellation does not by itself cancel the pass invoice. [Cowork passes](passes.md)

## Reservation purpose and invoice request

Every new reservation is explicitly made for either personal or business use. This purpose belongs to the reservation, not the mutable customer profile, and remains fixed so consumer and business transactions can be distinguished later. Historical reservations whose purpose was not collected remain unknown rather than being inferred.

A business reservation always requires an invoice and a complete business billing identity: legal name, company ID, address line 1, city, postal code, and country. Address line 2 and VAT ID are optional.

A personal reservation may optionally request an invoice. When requested, it requires the person's legal name, address line 1, city, postal code, and country; address line 2 is optional. Without a request, no invoice is issued and no billing fields are retained.

Switching purpose or disabling a personal invoice request removes billing values that are no longer applicable from the submission. Billing details do not affect price, but a change to the purpose, invoice request, or billing identity must not reuse checkout state or an accounting snapshot created for different values.

After payment and access-code fulfilment, the frozen billing identity may update the customer's current operational profile. An abandoned checkout never updates it, and earlier issued invoices remain unchanged.

## Delivery and later requests

The access-code email establishes fulfilment, so an invoice cannot be issued early enough to accompany that same message. After access delivery is confirmed, the issued invoice is sent in a dedicated follow-up to the reservation email address and as a matching internal copy. Delivery failure retains the same invoice and number and retries that document rather than issuing another one. Customer and internal deliveries may recover independently.

A post-order invoice request is available only for an eligible paid reservation with trustworthy source evidence, a verified right to manage that reservation, and no existing invoice. Knowing a public order reference alone is not authorization. The recipient is fixed to the verified reservation contact and is not editable during the request.

Historical reservations without trustworthy transaction facts or a verified recipient use a support fallback rather than reconstructing an invoice from current data.

## Customer account

A signed-in customer sees the invoices issued to their own customer record in the billing area of their account, with each invoice's number, issue date, total, and payment status, and the due date while payment is requested. They can download each invoice as a PDF and all of them as a CSV export (including partial credit notes and remaining amounts). A partially credited invoice stays valid, keeps its payment status (`Paid`, `Issued`, `Due`, or `Overdue`) alongside its partially credited mark, shows its credited and remaining amounts, lists each partial credit note for download, and requests only the remaining balance in its PDF, payment QR code, and resent email (or confirms the remaining amount paid once settled); a cancelled invoice stays listed, marked cancelled, with its own PDF unchanged and its corrective document downloadable. Access follows the account's active customer link: an account without one, an account awaiting deletion, and anyone signed out see no invoices, and a request for an invoice that isn't theirs is indistinguishable from a request for one that doesn't exist. Deleting the account ends this access, but issued invoices are accounting records and are retained.

## Administration and privacy

Authorized operators may view invoices by reservation or customer and generate their presentation on demand. Missing historical protection keys or unreadable versions are explicit unavailable states, not permission to substitute current facts.

Plaintext billing data and rendered invoices must not appear in general reservation records, logs, traces, analytics, caches, or unrelated client payloads. Protection material is retained for as long as any corresponding accounting record must remain readable.
