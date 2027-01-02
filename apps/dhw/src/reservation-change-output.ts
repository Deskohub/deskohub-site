import type {
  AdministrationReservationDetailType,
  AdministrationReservationPaymentFactsType,
} from "@deskohub/workspace-admin-api";
import { formatMoney } from "./discount-output";

/** The reservation by ID, day, product, customer and status. */
export const formatReservationReference = (
  summary: AdministrationReservationDetailType["reservation"]
) =>
  `${summary.id} (${[
    summary.startsAt && summary.endsAt
      ? `${summary.startsAt} to ${summary.endsAt}`
      : (summary.date ?? summary.startsAt ?? "Unknown date"),
    summary.typeLabel,
    summary.customer?.displayName ?? summary.customerId,
    summary.status.label,
  ].join(" · ")})`;

const fundingLines = {
  paid: [],
  free: ["Payment: free reservation, nothing was paid."],
  pass: ["Payment: covered by a pass."],
  unpaid: ["Payment: nothing was paid."],
} as const satisfies Record<
  AdministrationReservationPaymentFactsType["funding"],
  readonly string[]
>;

const passEntryLines = {
  returned: "Its Entry pack entry goes back to the pack.",
  kept: "Its Entry pack entry stays used.",
  staff_decides:
    "Its Entry pack entry goes back only if the booking was cancelled in time.",
  taken_again: "It uses an Entry pack entry again.",
} as const satisfies Record<
  NonNullable<AdministrationReservationPaymentFactsType["passEntry"]>,
  string
>;

const formatPaymentFacts = ({
  amounts,
  funding,
  passEntry,
}: AdministrationReservationPaymentFactsType): readonly string[] => {
  const restores = amounts !== null && amounts.dropped.value > 0;
  return [
    ...fundingLines[funding],
    ...(amounts
      ? [
          [
            `Paid: ${formatMoney(amounts.paid)}`,
            ...(amounts.returned.value > 0
              ? [`already returned: ${formatMoney(amounts.returned)}`]
              : []),
            ...(restores
              ? [`no longer to return: ${formatMoney(amounts.dropped)}`]
              : []),
            ...(!restores || amounts.toReturn.value > 0
              ? [`to return: ${formatMoney(amounts.toReturn)}`]
              : []),
          ].join(" · "),
        ]
      : []),
    ...(passEntry ? [passEntryLines[passEntry]] : []),
  ];
};

/**
 * What the operator reads before confirming a cancellation or restoration,
 * and the payment facts the request confirms, from the same reading. Servers
 * that predate the facts get none.
 */
export const planReservationChange = ({
  paymentFacts,
  reservation,
}: Pick<
  AdministrationReservationDetailType,
  "paymentFacts" | "reservation"
>) => ({
  lines: [
    `Reservation ${formatReservationReference(reservation)}`,
    ...(paymentFacts ? formatPaymentFacts(paymentFacts) : []),
  ],
  input: paymentFacts ? { confirmedPaymentFacts: paymentFacts } : {},
});
