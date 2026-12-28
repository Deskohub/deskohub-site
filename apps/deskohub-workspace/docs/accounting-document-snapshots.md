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

An issued invoice is never changed or deleted. A payment recorded after an ad-hoc invoice was issued as unpaid is kept as a separate record beside it, and the rendered invoice shows it. Cancelling it issues a corrective document (credit note) that reverses the whole invoice; the invoice stays retained as it was issued. The supplier is not a VAT payer, so the corrective document is not a corrective tax document.

- A corrective document has its own number in the annual `WS-OD-YYYY-NNNNNN` sequence in Prague time, its own issue date, and a reference to the number and issue date of the invoice it cancels. Committed numbers are never reused and a failed cancellation does not consume a number.
- It copies the supplier, buyer, currency and items of the invoice with negated amounts, and states whether the paid amount is to be refunded. It is rendered only from its own record.
- An invoice is cancelled at most once. Repeating a cancellation returns the existing corrective document and sends nothing again.
- Cancelling a reservation's invoice cancels the reservation, and cancelling a reservation cancels its valid invoice. Both happen as one operation: either both are cancelled or neither is. A reservation that was cancelled before invoice cancellation existed keeps its invoice valid until an operator cancels it.
- When the invoice was ever accepted for delivery to the customer, or its delivery to them is under way, the customer is emailed a cancellation notice with the corrective document. The internal accounting copy always receives it. A failed notice never undoes the cancellation; it can be retried, and no audience receives two accepted notices for one cancellation.
- Who cancelled, when, through which channel and why is recorded. The record keeps the operator's login email when the operator's account is later deleted.
- Operators may hide a cancelled invoice from the administration list. Only cancelled invoices can be hidden. A hidden invoice remains retained and is reachable through the administration API; hiding changes nothing for the customer.
- Refunds are unaffected: a cancelled paid reservation still needs its refund, as before.

## Pass purchases

Each payment attempt of a pass purchase receives the same protected source snapshot. The purchase follows the reservation rules for purpose and billing: a business purchase always gets an invoice, and a personal purchase gets one when the buyer asks for it. The invoice bills the pass, uses the next number in the same invoice sequence, and is issued from the snapshot after payment is confirmed. Withdrawing from a pass or an operator cancelling it does not by itself cancel its invoice. [Cowork passes](passes.md)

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

A signed-in customer sees the invoices issued to their own customer record in the billing area of their account, with each invoice's number, issue date, total, and payment status, and the due date while payment is requested. They can download each invoice as a PDF and all of them as a CSV export. A cancelled invoice stays listed, marked cancelled, with its own PDF unchanged and its corrective document downloadable. Access follows the account's active customer link: an account without one, an account awaiting deletion, and anyone signed out see no invoices, and a request for an invoice that isn't theirs is indistinguishable from a request for one that doesn't exist. Deleting the account ends this access, but issued invoices are accounting records and are retained.

## Administration and privacy

Authorized operators may view invoices by reservation or customer and generate their presentation on demand. Missing historical protection keys or unreadable versions are explicit unavailable states, not permission to substitute current facts.

Plaintext billing data and rendered invoices must not appear in general reservation records, logs, traces, analytics, caches, or unrelated client payloads. Protection material is retained for as long as any corresponding accounting record must remain readable.
