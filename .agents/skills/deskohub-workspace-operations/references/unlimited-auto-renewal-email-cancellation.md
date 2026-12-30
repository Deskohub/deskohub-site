# Unlimited auto-renewal cancellation via email (`workspace@deskohub.cz`)

Under VOP §16.6, a customer can stop automatic renewal of an Unlimited
membership either in **Account → Passes** (which takes effect immediately and
sends an automated transactional confirmation email) or by sending an
unequivocal cancellation notice to `workspace@deskohub.cz`.

This runbook covers the staff workflow for requests received at
`workspace@deskohub.cz`.

## 1. Check the decisive receipt timestamp

- Record the email's **receipt timestamp in `Europe/Prague`** (from the
  receiving mail server headers, not the sender's local clock).
- Compare that timestamp against the renewal cutoff: **`00:00` Prague time
  (`Europe/Prague`) on the scheduled renewal date (`nextRenewalOn`)**.
- Any unequivocal notice received before `00:00` Prague time on `nextRenewalOn`
  is timely for that renewal cycle.

## 2. Identify the customer and renewal agreement

- Match the sender's email (or order reference, if provided) to the customer's
  account and active Unlimited pass purchase (`pass_purchases` where
  `product = 'unlimited'`, joined with `unlimited_renewal_agreements` on
  `renewal_agreement_id`). The agreement is open while `ended_at` is null. One
  agreement covers every following pass, so there is only one to stop.
- If the request is ambiguous or comes from an unverified address that cannot
  be matched to an account, reply promptly asking for the order reference or
  the account email address.

## 3. Stop renewal (or refund a late-processed timely notice)

- **Before renewal charge initiates**: end the open renewal agreement
  so no renewal charge is initiated on `nextRenewalOn`.
- **Timely notice processed after a renewal charge already initiated**
  (VOP §16.6): cancel the renewed period and refund that renewal charge in full
  without undue delay.

## 4. Send the staff confirmation reply

Reply to the customer **without undue delay** in their language, confirming:

1. Automatic renewal for the Unlimited membership has been stopped and no
   further renewal charges will be initiated.
2. The **order reference** (`orderId`).
3. The **decisive `Europe/Prague` receipt timestamp** of their cancellation
   notice.
4. The **final day of paid access** (`lastPaidDay`, i.e. the day before
   `validUntil`), confirming access continues through the end of the paid
   period.
5. If a timely notice was processed after a renewal charge initiated, confirm
   that the renewed period has been cancelled and the full refund has been
   initiated.
