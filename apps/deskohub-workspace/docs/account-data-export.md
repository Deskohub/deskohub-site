# Account data export

## Purpose

The account data export lets a signed-in customer download a machine-readable
ZIP archive of the personal data the Workspace holds about them in its own
records, attributed to the verified account and its linked booking-system
customer. The download is a self-service convenience. It is **not** a
fulfillment of a statutory access request under Article 15 GDPR or a
data-portability request under Article 20 GDPR, it is **not** a claim of full
GDPR compliance or completeness, and it does not replace those requests.

## Where customers find it

The download sits on the account's Legal & Privacy page, below the consent
preferences. The page explains what the archive contains, lists its sections
in a disclosure, and explains what it leaves out, in every customer language.
Only a signed-in customer who can download the archive (see Delivery and
retention) sees it; the page never offers a download it would refuse.

## Scope

Every archive contains a manifest, exactly the twelve data sections below,
and a PDF copy of every invoice issued to the customer and of every credit
note (full cancellation or partial credit note) issued for those invoices.
Nothing else is included.

1. **Identity**: the account identifier, the verified login email, the stored
   display name, the saved language preference (or a note that none was
   chosen), account timestamps, and the deletion-request status.
2. **Passkeys**: the passkeys registered for signing in: each passkey's label,
   the provider it was recognized as, and when it was added. Public keys,
   credential identifiers, and signature counters are not included.
3. **Connected assistants**: the AI assistants the customer connected to the
   account: each assistant's identifier, name, and host, the permissions
   granted, whether it may use administration tools, and when it was
   connected and its permissions last changed. Access and refresh tokens and
   client secrets are not included.
4. **Booking profile**: the customer profile held by the booking-system
   provider (Dotypos): names, phone number, and billing details. When no
   profile exists, the section says so explicitly.
5. **Reservation history**: the reservation summaries from the booking
   system, current and past: product, times, seats, and status.
6. **Workspace reservations**: the Workspace's own records behind the
   customer's bookings: product purpose, reservation, payment, and fulfillment
   state, and lifecycle timestamps.
7. **Payments**: payment attempts for the customer's own reservations:
   provider kind, status, refund state, amount, timestamps, and any
   late-payment recovery outcome.
8. **Discount applications**: discounts applied to the customer's payments:
   label, the amounts before and after, and when each was applied.
9. **Invoices**: metadata of invoices issued to the customer, whether and when
   each was cancelled with the number of the credit note that cancelled it,
   whether the administration hid it from its own invoice list, and the
   delivery status of each customer invoice email.
10. **Consents**: the customer's current marketing communication consent
    record, the earlier ones it replaced with when each was given and
    withdrawn, the customer's analytics cookie consent decisions with where
    and when each was made, and the legal-acceptance evidence recorded for the
    customer's own reservations, with the document version each acceptance was
    given under.
11. **Access grants**: door-access grants for the customer's own reservations:
    grant state and the access interval, and for every PIN issued the hours
    the lock accepts it, when it was issued, and when and why it was replaced
    or withdrawn. No access codes, PINs, or credentials.
12. **Withdrawals**: the customer's online withdrawals from contracts: which
    contract, when the withdrawal was submitted, the amount paid and the
    amount owed back, and whether processing is complete. The withdrawal
    confirmation email itself is not stored, so it is not included.

### Invoice and credit note documents

Each invoice issued to the customer is included as its own PDF, named after
its invoice number and placed in an `invoices` folder. Any credit note issued
against an invoice — whether a full cancellation or a partial credit note — is
included the same way in a `corrective-documents` folder, named after its
document number. A customer without invoices gets no documents. The PDFs are
the same documents the customer can download one by one from the account's
billing page.

### Manifest

The manifest carries the archive's schema version (currently 7), describes
every section, lists every included PDF document with a description of its
kind, and carries the notes described under "Honesty rules". Every entry in
the archive is either the manifest, one of the sections, or a document the
manifest lists.

### Size limits

One archive covers up to 500 invoices and up to 500 credit notes, and its
contents together are at most 14 MiB (one invoice PDF is about 10 KB). Each
section also has a fixed record limit.
When the customer's records exceed a limit, no archive is produced, and the
customer can make a full data-protection request instead.

## Explicit exclusions

The archive deliberately excludes the following. Customers can request them
through the full data-protection request described below.

- **Credentials and secrets**: session and sign-in tokens, passkey public keys
  and credential identifiers, assistant access and refresh tokens and client
  secrets, payment security tokens and payment-page links, access codes and
  PINs, and provider credentials. Session records are not exported at all.
- **Other customers' and third-party records**: every section covers only
  records attributed to the customer through the verified account link. A
  record that cannot be attributed that way is never exported.
- **Unlinked records**: guest records and other records not linked to the
  customer's account.
- **Processor-held data**: analytics events, technical and abuse-prevention
  logs, email delivery logs held by the email provider, and booking-system
  data beyond the profile and reservation history.
- **Internal workflow detail**: internal checkout and provider identifiers,
  internal failure codes, and internal emails.

## Honesty rules

- The archive states that it was assembled from different systems during one
  request, so data that changed meanwhile may appear in only some sections or
  documents.
- The archive states that it is not a complete copy of every record Deskohub
  holds, and that the excluded categories remain available through a full
  data-protection request.
- Neither the product copy nor this document claims that the download is
  complete or fulfills a statutory request on its own. Data held by processors
  and other excluded records are provided only through the full request path.

## Delivery and retention

- The archive is generated fresh for every download and delivered only as a
  download to the signed-in customer. It is not emailed, not stored, and has
  no shareable link.
- The download is available only while the customer's verified account is
  linked to its customer record and not being deleted. After deletion,
  remaining records can be requested only through the full request.
- When any part of the archive can't be produced, including any single
  invoice or credit note document, the customer gets no file at all, never a
  partial one, and can try again or make a full request.

## Full statutory requests

This export does not include all retained personal data and does not create a
format-migration guarantee. Full access and portability requests remain
available through the privacy contact published on the website's privacy
policy page, which also describes the processing purposes, retention periods,
recipients, and rights that apply to those requests.
