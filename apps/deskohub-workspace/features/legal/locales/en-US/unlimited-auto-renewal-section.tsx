import type { LegalSection } from "../../legal-document-body";
import { contactEmail } from "../operator-details";

export const unlimitedAutoRenewalSection: LegalSection = {
  heading: "16. Automatic renewal of Unlimited memberships",
  body: [
    "16.1 Only Clients buying an Unlimited membership for themselves can choose automatic renewal. The contract then continues indefinitely with no further minimum commitment. Each period lasts 30 calendar days, using Prague time. Without renewal, access ends when the paid period ends.",
    <>
      16.2 The{" "}
      <a
        className="text-burned-orange underline underline-offset-4"
        href="/en-US/pricing"
        hrefLang="en-US"
      >
        Pricing page
      </a>{" "}
      lists current memberships, included services and prices. The renewal price
      is the amount shown in the order summary for each subsequent period,
      including selected recurring add-ons. Updating the price list alone does
      not change that amount. Discounts apply only to the first period.
      Automatic renewal is unavailable if the first period is free.
    </>,
    "16.3 The Client pays for the first period at checkout. Before ordering, the Client sees the selected services, start date, first payment, renewal amount and next payment date. The Provider charges the agreed amount at the start of each subsequent period. For business purchases, the Provider issues an invoice for each paid renewal using the saved billing details. Changes for the next invoice must be made before 00:00 Prague time on the renewal date.",
    "16.4 Automatic renewal requires the Client’s separate, express consent for the Provider to charge the agreed amount to the card every 30 calendar days until renewal is cancelled. The Provider emails the Client the accepted terms, confirmation of consent, amounts, payment dates and cancellation instructions.",
    "16.5 Seven calendar days before each scheduled charge, the Provider emails the Client the payment date and amount, the next membership period, the cancellation deadline and a direct link to manage renewal. This reminder is independent of marketing consent.",
    <>
      16.6 The Client can cancel renewal free of charge in their Account or by
      sending a clear notice to{" "}
      <a
        className="text-burned-orange underline underline-offset-4"
        href={`mailto:${contactEmail}`}
      >
        {contactEmail}
      </a>
      . Cancellation takes effect when submitted in the Account or when the
      Provider receives the email. To prevent the next charge, this must happen
      before 00:00 Prague time on the renewal date. Deleting the Account also
      cancels renewal immediately. The Provider confirms cancellation without
      undue delay and makes no further charges. Access continues until the paid
      period ends. If a charge goes through despite timely cancellation, the
      Provider cancels the new period and refunds the full charge without undue
      delay.
    </>,
    "16.7 The Provider secures capacity for the entire next period before charging. If the agreed service or specific Reserved Desk is unavailable, the Provider agrees an alternative with the Client or stops renewal without charging. A new price, a change to recurring add-ons or a material service change requires fresh consent before charging. If the Client buys another Unlimited membership for themselves or receives one as a gift covering the renewal date, the earlier renewal stops. Entry packs and gifts bought for others do not affect it. The Provider cancels any duplicate renewal and refunds it in full without undue delay. The new membership renews only with separate consent at checkout.",
    "16.8 If a renewal payment fails, the Provider informs the Client and offers a new checkout without automatically retrying the charge. Access ends when the paid period ends unless the next period is paid for. The Client can change cards in their Account without stopping renewal. The existing card remains in use until the Account confirms the change. For the next renewal, confirmation must come before 00:00 Prague time on the renewal date. Changing cards does not change the agreed amount or renewal date.",
    "16.9 Section 9 governs the Consumer’s right to withdraw and any refund. Valid withdrawal also stops automatic renewal.",
  ],
};
