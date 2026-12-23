# Reservation families

The [reservation product specification](../../../../apps/deskohub-workspace/docs/reservation-products.md) defines each family's offers, prices, eligibility, and limits. This reference covers how to model them.

## Family modules

- Families use the discriminator `kind: "cowork" | "meeting-room" | "office"`. Branch over all families with `Match.discriminatorsExhaustive("kind")`. Effect errors and protocol unions may still use `_tag`.
- Each family owns its identity schema, product-key schema, key constructor, discount-target schema, and family-specific schemas and projections in `features/reservation/cowork-reservation-product.ts`, `meeting-room-reservation.ts`, or `office-reservation.ts`.
- Cross-family modules only compose family contracts and dispatch exhaustively, so a new family produces a type error: `features/checkout/product-identity.ts` for identities and keys, and `features/discounts/product-target.ts` for targets. Compose family-owned types for shared projections, such as family-sensitive availability errors, instead of redeclaring an anonymous union.
- Derive downstream schemas from the family schema fields instead of redeclaring literals. Import family identity types and codecs directly, without feature-specific aliases or re-exports.
- `entryTier` refines cowork only.
- Generic checkout pages own cross-family dispatch and shared visual primitives. Put family-specific status projections and summary item rendering in family-named modules, such as `features/checkout/checkout-summary-office.ts`. Move an existing family into its own module when a new family would otherwise add a one-off branch to a generic component.
- Reservation repositories compose family field enrichers in `withReservationKindFields` (`features/reservation/backend/workspace-reservation.repository.ts`) and derive `WorkspaceReservation` from its return type. Add future family enrichments there. Each enricher is generic over a reservation with decoded family details and returns empty fields for other families, like `withCoworkProductFields`.

## Product identities, keys, and targets

| Family | Identity | Product key |
| --- | --- | --- |
| Cowork | `{ kind: "cowork", tier }` | `cowork:${tier}` |
| Meeting room | `{ kind: "meeting-room", duration }` | `meeting-room:${unit}:${amount}` |
| Office | `{ kind: "office", seats, dayCount }` | `office:${seats}:${dayCount}` |

- A key encodes the complete identity, including the family. Never use a tier or duration alone as a key.
- Build keys only through the family constructor or `getWorkspaceProductKey`. Never interpolate them in quote construction or rendering code. Checkout summary item keys add a `product:` prefix, for example `product:cowork:open-space`.
- A discount or Calendar sale target names a reservation family (`{ kind }`) or, for cowork, one saleable tier (`open-space` or `reserved-desk`); a cowork target without a tier covers every cowork tier, including historical ones. Targets are stored as `product_target`.
- Quotes, purchases, commitments, summaries, and discount applications carry the complete `product_identity`. Keep the tier in eligibility matching with `workspaceProductTargetMatches`; never reduce an identity to `{ kind }` before matching, or a `reserved-desk` target could match `open-space`.
- An advertised-price batch carries the typed request as its only selection state. Derive tier, duration, or seats from the request's family details instead of returning a parallel wrapper that can drift.

## Persistence

Dotypos owns live reservation facts. `StoredOfficeReservationDetails` records the purchased office identity `{ kind: "office", seats, dayCount }`. The `seats` and `dayCount` fields are optional for older rows and rows the backfill could not resolve. Meeting-room details add the optional purchased `duration` and the optional `earlySetup` flag, which says how to read the Dotypos interval (see [Meeting rooms](#meeting-rooms)). Project live booked timing and seats from Dotypos. Transient signed checkout details carry duration and seats into pricing and hold creation.

Keep historical and provider-owned projections structural, so current purchase limits never make older data undecodable. Historical cowork tiers stay decodable.

Read and write `workspace_reservations.reservation_details` and `review_account_holds.reservation_details` only through `StoredReservationDetails` (`features/reservation/backend/stored-reservation-details.server.ts`). Both columns are untyped JSON, so a read stays an opaque value until the module decodes it. Use `decode`, `decodeRow` or `decodeRows` where a malformed document must fail the read with the reservation's ID, and `project` where a view shows less instead. Write every insert and update through `encode`; it checks the document against the readers' schema and dies on a document that fails it. In SQL, use its `kind`, `property` and `earlySetupMeetingRoom` accessors; they yield null for a malformed value, never a cast error. Don't hand-build JSON paths, and don't give the columns a Drizzle `$type` or cast a read to the document type. E2E code can't import the `server-only` module; it decodes with the persistence schema itself.

## Meeting rooms

- The duration is the semantic union defined by the catalog in `features/checkout/meeting-room-product-catalog.ts`: `{ unit: "hour", amount: 1 | 4 } | { unit: "day", amount: 1 }`. Carry it, with the selected Prague date, through form decoding, advertised pricing, normalized reservations, quote fingerprints, checkout details, and external reservation creation.
- Project duration into an interval at one time-domain boundary. Hourly products add elapsed hours to the Prague start time. The day product runs from the date's Prague midnight to the next Prague midnight, so it can last 23 or 25 hours.
- Never infer the product or price from an interval, and never normalize a rolling 24 hours into a day. Confirmed reservation display may classify a provider interval as a whole day only when it spans consecutive Prague midnights.
- Use `Temporal.PlainDate` and `Temporal.ZonedDateTime` for the arithmetic. Don't serialize `Temporal.Duration` as the identity, because it loses the midnight anchor. Never derive a minute-count identity.
- Eligibility checks the exclusive end, not the start.
- Early setup (`earlySetup`, `features/reservation/meeting-room-early-setup.ts`) holds the room from 15 minutes before the booked start. Dotypos stores that occupied interval; read the booked interval back through `decodeBookedReservation` with the stored details, and build the occupied one with `getMeetingRoomOccupiedInterval`. Overlap, `ensureAvailable`, and table assignment use the occupied interval; price, discounts, eligibility, and cancellation use the booked one. Details without the flag keep their booked interval.
- Each start-times entry carries `earlySetupAvailable`, the occupied interval evaluated by the same single-interval rule as the booked one. Meeting-room inventory starts the day before the start date, so a midnight start sees the previous evening's bookings. The form enables the checkbox only for a listed start whose setup is free, fetches the start list for a whole day too (its single midnight entry), and clears the choice once the list settles on a start that rules it out. Selection links write `earlySetup=true` only when chosen; absence means off.

## Offices

- The form captures `startsOn` and a positive `dayCount` and derives the inclusive `endsOn` at the form-to-order boundary. Build `dayCount` from the inclusive Prague date range.
- Carry the seat count as `seats` everywhere: form, advertised price, normalized reservation, availability, quote, checkout, Dotypos hold (`seats`), email, and status. Never route it through guest, attendee, or party-size fields.
- Office availability is queried without seats or an interval for every date from today through one calendar month ahead. Use the returned `unavailableDates` to disable start dates and to cap `dayCount` before the first unavailable date.
- Enforce the one-month horizon and the 672-hour limit at both the form and the untrusted server input (`features/reservation/office-reservation.ts`). Measure the elapsed hours between Prague midnights. Never reduce the rule to `dayCount <= 28`, because DST makes 28 days 671 or 673 hours.
- Source every visible office price from the advertised quote: `accessAmount` is the base price, and each seat choice is `getOfficeSeatsAmount` (`features/checkout/reservation-quote-office.ts`), one seat's `seatAmount` times the seats. The office summary item carries that total as `seatsAmount`, which the website and the customer API's quote show; never multiply it again at a caller. Never hard-code catalog amounts on the client.
- Each family's bookable window comes from `getBookableDates` (`features/reservation/bookable-dates.ts`): the customer API's offerings advertise it and booking-selection resolution checks it, so change the window there and both follow. The app reads it from the offering and never computes it.
- Exactly one assignable Dotypos table tagged `reservation:office` must exist. `getOfficeReservationSeatCapacity` (`features/office/backend/office-reservation-capacity.ts`) treats any other count as invalid configuration. Its seat capacity is the single source of the office seat maximum: the office page (`loadOfficeReservationSeatCapacity`) sets the form's seat choices and its page markdown from it, and `loadAdvisoryOfficeSeatCapacity` feeds the customer API offering's `maximumSeats` (which the app reads), booking-selection validation and the agent tools. Never hard-code the maximum in code, messages or the product catalog; copy takes it as a message parameter. Tests drive consumers with a capacity other than the live office's so a hard-coded value fails. The app's sample catalog mirrors the live value as `sampleOfficeMaximumSeats` for previews only.

## Team Table (planned)

The [Team Table product specification](../../../../apps/deskohub-workspace/docs/reservation-products.md#team-table-planned) defines customer eligibility, pricing, and placement. The [contract decision](https://github.com/Deskohub/deskohub-site/issues/1557#issuecomment-7205906093) defines the planned family contract.

- Use `kind: "table"` with identity `{ kind: "table", seats, durationMinutes }`, key `table:${seats}:${durationMinutes}`, and a whole-family target `{ kind: "table" }`. Derive the purchased duration in minutes from the elapsed interval in `{ kind: "table", seats, startsAt, endsAt }`.
- Store the purchased `seats` and `durationMinutes` as optional identity fields in `StoredTableReservationDetails`. Read live booked bounds from Dotypos.
- Size discovery and exact-capacity assignment use enabled, visible tables with both `reservation:table` and `cowork:open-space` tags. Advertise distinct positive integer capacities in ascending order. Omit the offer when no tables qualify or a qualifying table has an invalid capacity.
- Share one planner between advisory availability and live assignment. Execute reassignment under the affected Prague dates' capacity locks and verify the target against live inventory before holding it. Preserve each moved Workspace booking and its provider state with the [repacking journal](https://github.com/Deskohub/deskohub-site/issues/1556#issuecomment-7205860164).
- Once a Workspace reservation stores its Dotypos reservation number, Dotypos decides its table, time, and seats, because staff edit bookings there. Never recognise it by the stored table or note. Count its seat by number alone, whoever holds it. Before writing to it or opening the door for it, require number and customer (`isAttachedPassDayBooking`), and change its status with `setReservationStatusIf`, which checks the version it writes against. Choose the days to release by their live Dotypos date. The stored copy counts toward capacity only until the number is stored, while staff leave a pass day without a table, and while Dotypos can't account for a day its list omits (`locateOmittedPassDays`). Match the marker, table, interval, and seats exactly (`matchesUnlimitedPassDayHold`) only to find a booking whose number is not stored yet and to decide whether an automatic move may touch it.

## Cowork Reserved Desk stay

- **Stay** (`CoworkStay`, `features/reservation/cowork-stay.ts`): how long an Open Space or Reserved Desk desk is held from its arrival date, `day` or `overnight`. Overnight runs from the overnight changeover time (`workspaceSiteConstants.openingHours.overnightStayChangeover`, noon) on the arrival date to the same wall-clock time on the next date. Only `open-space` and `reserved-desk` (`overnightCoworkStayTiers`, checked with `canCoworkTierHaveOvernightStay`) have one; other tiers are always day stays. A day stay is the arrival date's service day: a Prague calendar day for every tier, Open Space included while `openingHours.openSpaceUsableUntil` is `null` (24/7). A non-null value restores an Open Space end time, read through `getOpenSpaceServiceDay`. Not a tier, not a product identity, and not a price input.
- The stay exists only on booking input and orders: the cowork order and form, booking selection, availability query, checkout details' reservation, table-assignment reservation, and the customer API and agent tool inputs. Absence means `day`; normalized orders and checkout details carry `stay: "overnight"` only. Never add it to `StoredReservationDetails`, accounting snapshots, or any other stored document.
- A booked reservation's stay comes from its Dotypos bounds through `getBookedCoworkStay({ tier, interval })`, the one derivation for display and recovery. Late-payment recovery reads the original Dotypos reservation to recreate an overnight stay.
- Derive the interval only with `getCoworkReservationInterval(Input)(tier, date, stay)`. Availability treats cowork query dates as arrival dates: an overnight query evaluates each date's noon-to-noon interval, loads inventory through the day after the last date, closes a date when it or the next date is fully occupied, and `ensureAvailable` checks the arrival date alone.
- `OvernightStayReleaseGate` (flag `overnight_stays`) decides whether any surface offers the stay. Booking selections reject `stay` as an invalid field while it's closed; `ReservationBooking` fails with `OvernightStayUnavailableError`. The customer catalog advertises it as the optional `overnightStay` times on the Open Space and Reserved Desk offerings, never as a new tier. Each cowork offering also carries optional `dayHours` (`getCoworkDayHours`): `{}` is a 24/7 day, `endsAt` an earlier end, and `upcoming` a scheduled change.

## Cowork Reserved Desk assignment

`features/checkout/backend/reservation/workspace-table-assignment.service.ts` builds the ranking occupancy for current `reserved-desk` assignments. Rank each enabled, displayable, assignable `cowork:open-space` table at `max(actual occupancy, seat capacity)`, and never add the two. Ranking is the only use of this value: candidate capacity and public availability use actual occupancy. Don't apply it to Open Space, historical tiers, meeting rooms, or offices.

## Assigned-table checks

`WorkspaceTableAssignmentService.getAssignedTableAvailability` checks whether the exact table a Dotypos reservation holds is still free, for example before a cancelled reservation is restored. It reads the reservation's held span (an early-setup meeting room's setup included), seats and table from the Dotypos record, any of which unreadable makes it unavailable, counts other `NEW` and `CONFIRMED` bookings with the assignment's occupancy rules (half-open overlap, expired local holds ignored, never the reservation itself), and applies the family rule: meeting rooms and offices need an otherwise empty table, cowork shares it up to the table's seat capacity. A missing, disabled or hidden table is unavailable. It never picks another table, and it reads Dotypos, so callers run it outside every transaction.
