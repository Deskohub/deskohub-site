import type {
  AdministrationReservationDetailType,
  AdministrationReservationPaymentFactsType,
} from "@deskohub/workspace-admin-api";
import { formatMoney } from "./discount-output";

/** The reservation by ID, day, product, customer and status. */
const formatReservationReference = (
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
  const total = (field: keyof (typeof amounts)[number]) => {
    const some = amounts.filter((amount) => amount[field].value > 0);
    return {
      any: some.length > 0,
      // Each currency on its own: a transfer may come in another one.
      text: (some.length > 0 ? some : amounts.slice(0, 1))
        .map((amount) => formatMoney(amount[field]))
        .join(" + "),
    };
  };
  const returned = total("returned");
  const dropped = total("dropped");
  const toReturn = total("toReturn");
  return [
    ...fundingLines[funding],
    ...(amounts.length > 0
      ? [
          [
            `Paid: ${total("paid").text}`,
            ...(returned.any ? [`already returned: ${returned.text}`] : []),
            ...(dropped.any ? [`no longer to return: ${dropped.text}`] : []),
            ...(!dropped.any || toReturn.any
              ? [`to return: ${toReturn.text}`]
              : []),
          ].join(" · "),
        ]
      : []),
    ...(passEntry ? [passEntryLines[passEntry]] : []),
  ];
};

/**
 * What the operator reads before confirming a cancellation or restoration,
 * and the version of it the request confirms, from the same reading. Servers
 * that predate the facts get none.
 */
export const planReservationChange = ({
  factsVersion,
  paymentFacts,
  reservation,
}: Pick<
  AdministrationReservationDetailType,
  "factsVersion" | "paymentFacts" | "reservation"
>) => ({
  lines: [
    `Reservation ${formatReservationReference(reservation)}`,
    ...(paymentFacts ? formatPaymentFacts(paymentFacts) : []),
  ],
  input: factsVersion ? { confirmedFactsVersion: factsVersion } : {},
});
