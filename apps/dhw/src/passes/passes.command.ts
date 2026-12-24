import {
  AdministrationPassId,
  type AdministrationPassWithdrawalDayType,
  type AdministrationPassWithdrawalType,
} from "@deskohub/workspace-admin-api";
import { Console, Effect } from "effect";
import { Argument, Command } from "effect/cli";
import {
  commandGroup,
  defineDhwOperationBindings,
} from "../cli-operation-bindings";
import {
  confirmationFlag,
  confirmChange,
  reportCancellation,
  runAuthenticatedCommand,
} from "../command-runtime";
import { formatMoney } from "../discount-output";

/** Where to find the booking in Dotypos, when staff moved it to another date. */
const movedTo = ({
  date,
  bookedOn,
}: Pick<AdministrationPassWithdrawalDayType, "date" | "bookedOn">) =>
  bookedOn.every((booked) => booked === date)
    ? ""
    : `Dotypos now has it on ${[...new Set(bookedOn)].join(", ")}. `;

const dayGuidance = ({
  reason,
  bookedOn,
}: AdministrationPassWithdrawalDayType) =>
  ({
    "not-cancelled":
      "Dotypos hasn't cancelled this booking yet. Workspace keeps trying. If it stays, cancel it in Dotypos and retry.",
    "moved-to-kept-day": `Staff moved this booking to ${bookedOn[0] ?? "another date"}, which the customer keeps. The withdrawal finishes once that date passes. To finish sooner, cancel the booking in Dotypos and retry.`,
    "two-bookings":
      "Dotypos has more than one booking for this day. Cancel the extra ones in Dotypos and retry.",
    "booking-not-found":
      "Workspace asked Dotypos for this booking and can't find it. Check that date in Dotypos, cancel a leftover booking, and ask the developers to finish the withdrawal.",
    "desk-move":
      "The booking's move to another table must finish first. If it doesn't, ask the developers.",
  })[reason];

const blockerGuidance = {
  "pass-change":
    "A change to this pass must finish first. Workspace finishes it by itself. If the pass's audit trail on the administration site lists dates, check those bookings in Dotypos. If the change stays unfinished, ask the developers.",
  "dotypos-unavailable":
    "Dotypos can't be read right now, so the days it holds up are unknown. Try again later.",
} as const;

const formatPassWithdrawal = (withdrawal: AdministrationPassWithdrawalType) => [
  [
    withdrawal.passId,
    withdrawal.product,
    `submitted ${withdrawal.submittedAt}`,
    `refund ${formatMoney(withdrawal.refundAmount)}`,
    withdrawal.settlement,
  ].join("\t"),
  ...withdrawal.steps
    .filter(({ status }) => status !== "done")
    .map(({ step, status, failureCode, retryAt }) =>
      ["", step, status, failureCode, retryAt]
        .filter((value) => value !== null)
        .join("\t")
    ),
  ...(withdrawal.blocker ? [`\t${blockerGuidance[withdrawal.blocker]}`] : []),
  ...withdrawal.days.map(
    (day) => `\t${day.date}\t${day.reason}\t${movedTo(day)}${dayGuidance(day)}`
  ),
  ...withdrawal.givenAwayDays.map(
    (day) =>
      `\t${day.date}\t${movedTo(day)}The booking has another customer in Dotypos, so it stays. Cancel it there if it is a mistake.`
  ),
];

const heldWithdrawalsCommand = Command.make("held-withdrawals", {}, () =>
  runAuthenticatedCommand((api, accessToken, json) =>
    Effect.gen(function* () {
      const held = yield* api.listHeldPassWithdrawals(accessToken);
      if (json) {
        yield* Console.log(JSON.stringify(held));
        return;
      }
      yield* Console.log(
        [
          `Pass withdrawals held up: ${held.total}`,
          ...held.withdrawals.flatMap(formatPassWithdrawal),
        ].join("\n")
      );
    })
  )
).pipe(
  Command.withDescription(
    "List pass withdrawals that are held up, why, and what to do"
  )
);

const retryWithdrawalCommand = Command.make(
  "retry-withdrawal",
  {
    passId: Argument.String("pass-id").pipe(
      Argument.withSchema(AdministrationPassId)
    ),
    yes: confirmationFlag,
  },
  ({ passId, yes }) =>
    runAuthenticatedCommand((api, accessToken, json) =>
      Effect.gen(function* () {
        const confirmed = yield* confirmChange(
          "administration.retryPassWithdrawal",
          yes,
          json,
          `Retry the customer withdrawal for pass ${passId}? This can send withdrawal emails and cancel the pass's bookings in Dotypos.`
        );
        if (!confirmed) {
          yield* reportCancellation(json);
          return;
        }
        const result = yield* api.retryPassWithdrawal(accessToken, passId);
        yield* Console.log(
          json
            ? JSON.stringify(result)
            : [
                {
                  settled: "Withdrawal settled.",
                  failed:
                    "Withdrawal could not be settled. Automatic retries continue.",
                  already_settled: "Withdrawal was already settled.",
                  in_progress:
                    "Another attempt took over settlement. Check held withdrawals again in a few minutes.",
                }[result.outcome],
                ...formatPassWithdrawal(result.withdrawal),
              ].join("\n")
        );
      })
    )
).pipe(Command.withDescription("Retry a customer's pass withdrawal now"));

export const passesCommand = commandGroup(
  "passes",
  "See and retry held-up pass withdrawals",
  defineDhwOperationBindings({
    "administration.listHeldPassWithdrawals": heldWithdrawalsCommand,
    "administration.retryPassWithdrawal": retryWithdrawalCommand,
  })
);
