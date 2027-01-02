# `dhw` Workspace administration

`dhw` gives authorized Deskohub operators a command-line view of the same Workspace administration capabilities available in the operator dashboard.

## Authentication and sessions

An operator starts authentication in the CLI and approves the short-lived request in the administration while signed in to an account that holds the administrator role. Successful approval creates a named administration session for that device. The session acts as the approving account: it records that account on the invoices and access codes it creates, and it stops working as soon as the account loses the administrator role.

Sessions may be listed, renamed, and revoked. A session label helps an operator recognize a device but does not change its identity or access. Revoked access is removed from the device when the service reports it.

## Read capabilities

Operators may read:

- the administration overview, including recent and new customers and reservations awaiting refund work, and pass withdrawals and pass changes that are held up;
- reservations and their current lifecycle;
- committed operator cancellation and restoration events for a reservation with `dhw reservations audit <reservation-id>`. Use `--before <event-id>` with the cursor returned for the next page. A completed cancellation shows the operator's answer when they had to say whether it was in time. Each page read is recorded;
- customers' pass withdrawals that are held up, with the reason and what to do, using `dhw passes held-withdrawals`;
- pass changes that are held up, and unpaid or cancelled Unlimited passes that still have bookings, with the days to check in Dotypos, using `dhw passes held-changes`;
- bookings, payment orders, and payment operations, with the reservation or pass each paid for;
- all linked reservations per day over the last year;
- customers, their Workspace reservation history, and their reservations per day over the last year;
- discount definitions, codes, scheduled sales, and the Dotypos discount groups;
- invoice creation defaults, and a rendered preview of an invoice before it's created;
- issued invoices and their PDFs, including partially credited and cancelled invoices with their credit notes and notice states, and cancelled invoices hidden from the dashboard, which a list shows only on request. A list can be narrowed by invoice number, customer, reservation, pass, payment state and email delivery state;
- email campaigns, their per-locale texts in Czech, English, German, Ukrainian, Slovak, Vietnamese, and Hindi, current recipients, and delivery status;
- saved campaign audiences and email templates, including rendered template previews, and the inbox that receives test emails;
- automated campaigns: their flow, activation readiness, dry runs, published versions, runs with their timelines and counts, and the automation engine's health;
- descriptions and next starts of calendar expressions;
- the accounts that hold the administrator role; and
- issued administration sessions.

Search and filters use the same business definitions as the dashboard. Human output is compact; machine-readable output retains the complete supported result without changing the meaning of a command.

## Mutation capabilities

Operators may:

- create, update, disable, or delete eligible discounts and codes;
- assign product families and customer audiences to a code;
- set or clear a customer's discount group;
- create, update, duplicate, or delete draft email campaigns, sent once or by an automation, with each locale's body written in Markdown;
- replace an automated campaign's flow, dry-run it, with each email's subject and preview line, activate it after a completed dry run of the current draft, and pause, resume, or archive it;
- create, update, archive, unarchive, or delete saved campaign audiences;
- send a campaign's test emails, then send the campaign with the confirmation code from the latest test email, and retry the recipients it didn't reach, optionally including those whose delivery is unconfirmed and who may already have the email. The customer's dates, products, statuses and discount percentages an Email Library email shows read in the language each email is sent in;
- fill the booked product of older meeting-room and office reservations from their Dotypos booking, first as a dry run;
- retry a customer's held-up pass withdrawal with `dhw passes retry-withdrawal <pass-id>`, which can send its emails and cancel the pass's bookings in Dotypos;
- cancel or restore a reservation after reading whose it is, the product, the day, what was paid, what was already returned and what is still to return. If any of it changed since, the server changes nothing and the operator runs the command again. Cancelling an invoice together with its reservation works the same way;
- finish a reservation that was cancelled only in Dotypos with `dhw reservations cancel`, which changes nothing in Dotypos. When it asks whether the booking was cancelled before the booked day ended, answer with `--cancelled-in-time yes` or `no`: `yes` returns the Entry pack entry that paid for it;
- retry an invoice email that is missing or failed. For 24 hours the email provider refuses to repeat an email it already accepted if its content has changed since; the command then says so, because the recipient most likely has the first one;
- issue a partial credit note against a live invoice with `dhw invoices credit <invoice-id> --amount <decimal>` (with optional `--event-date <YYYY-MM-DD>` in Prague time when the accounting event happened earlier, and download it with `dhw invoices download <invoice-id> --credit-note <credit-note-id>`);
- cancel an invoice with a credit note (with optional `--event-date <YYYY-MM-DD>` in Prague time when the accounting event happened earlier). The confirmation says when the customer, who already received the invoice, will be emailed a cancellation notice, when the invoice's reservation is cancelled with it, and when the invoice bills an active pass, which stays active; the cancellation is refused if the notice or the reservation changed since. Cancelling a reservation cancels its invoice the same way, and its confirmation says so;
- mark a manual invoice issued as unpaid as paid on a given date, which can't be undone and doesn't notify the customer;
- hide a cancelled invoice from the dashboard, which can't be undone; it stays readable here;
- retry a cancelled invoice's failed cancellation notices, which never sends the invoice email again;
- grant an account the administrator role, or revoke another account's role;
- grant an account the administrator role and link the records a pre-account administrator username wrote to it, first as a dry run; and
- rename or revoke administration sessions.

Creating a code may create its discount benefit atomically. Fixed-money values use the currency's minor units. An omitted schedule or global-use limit means unrestricted along that dimension.

Destructive or access-broadening operations require explicit confirmation. This includes granting or revoking the administrator role, deleting resources, removing the final audience restriction, revoking a session, changing a customer's discount group, removing a customer from a restricted code, archiving or deleting a campaign audience, deleting a campaign, sending or retrying a campaign, retrying a pass withdrawal, activating, pausing, resuming, or archiving an automation, or filling reservation products. Non-interactive execution must provide that confirmation deliberately.

Discount-management mutations and the creation or duplication of campaigns and campaign audiences are safe to retry after an ambiguous connection failure. The same administration session and request identity must return the original result rather than apply the mutation twice.

## Product support

The CLI supports current macOS and Linux builds. Windows is not currently supported. Interactive commands may offer a verified update, while machine-readable, redirected, and automated invocations remain stable and non-interactive.
