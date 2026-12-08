---
name: deskohub-workspace-domain
description: Workspace reservation families, Reserved Desk stay, overnight stay, reservation author, reservation customer, customer account, deleted-account tombstone, booked by, cowork, meeting room, office, product identity, product keys, discount targets, Temporal, timezone, Prague dates, DST, Calendar sales, discount definitions, email campaigns, customer events, cancellation event, restored reservation, campaign audiences, recipients, test send, confirmation code, analytics consent decision, current decision, consent mirror, analytics consent ledger, silent grant, analytics preference, opt-out, PostHog person anonymisation, cross-device withdrawal, person-linked, reservation-keyed.
---

# Deskohub Workspace domain

Read the reference that matches the change:

- [references/reservations.md](references/reservations.md): reservation families, product identities and keys, discount targets, meeting-room durations, office ranges and seats, the Reserved Desk stay, and Reserved Desk ranking.
- [references/reservation-parties.md](references/reservation-parties.md): reservation author, reservation customer, customer account, and deleted-account tombstone.
- [references/temporal.md](references/temporal.md): timezone, Temporal types, formatting, Dotypos interval decoding, and stored instant precision.
- [references/sales-calendar.md](references/sales-calendar.md): Calendar sales, stored discount definitions, sale eligibility, and the sale source cache.
- [references/email-campaigns.md](references/email-campaigns.md): campaign glossary, audience filters, recipient resolution, send confirmation, automation trigger re-checks, and the customer events of a restored reservation.
- [references/analytics-consent.md](references/analytics-consent.md): consent decision, current decision, mirror, decision sources, silent grant, analytics preference, opt-out, anonymisation, cross-device withdrawal, person-linked and reservation-keyed events, and the ledger's ordering rules.
- Changes to discount stacking, basis-point or referrer rounding, referral pricing or recognition, or voucher credit admission: run the property check in the `verify-pricing-and-discount-math` skill.

Read the business [reservation product](../../../apps/deskohub-workspace/docs/reservation-products.md) and [discount](../../../apps/deskohub-workspace/docs/discount-codes.md) specifications before changing customer-visible eligibility, duration, pricing, or availability.

Update the matching reference when developer feedback changes a durable domain invariant.
