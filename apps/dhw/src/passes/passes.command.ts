import {
  type AdministrationHeldPassChangeType,
  AdministrationPassId,
  type AdministrationPassWithdrawalDayType,
  type AdministrationPassWithdrawalType,
  type AdministrationUnreleasedPassType,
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
      "Workspace asked Dotypos for this booking and can't find it. Check that date in Dotypos and cancel a leftover booking. If none turns up within a day, Workspace finishes the withdrawal without it.",
    "desk-move":
      "The booking's move to another table must finish first. If it doesn't, ask the developers.",
  })[reason];

const unreleasedGuidance = {
  "not-cancelled":
    "Dotypos hasn't cancelled this booking yet. Workspace keeps trying. If it stays, cancel it in Dotypos.",
  "booking-not-found":
    "Workspace asked Dotypos for this booking and can't find it. Check that date in Dotypos and cancel a leftover booking. If none turns up within a day, Workspace stops looking.",
  "two-bookings":
    "Dotypos has more than one booking for this day. Cancel the extra ones in Dotypos. Workspace then cancels the last one by itself.",
} as const;

const formatUnreleasedPass = ({
  passId,
  validFrom,
  days,
}: AdministrationUnreleasedPassType) => [
  [passId, "unlimited", `from ${validFrom}`].join("\t"),
  ...days.map(
    (day) =>
      `\t${day.date}\t${day.reason}\t${movedTo(day)}${
        day.reason === "desk-move" || day.reason === "moved-to-kept-day"
          ? dayGuidance(day)
          : unreleasedGuidance[day.reason]
      }`
  ),
];

const blockerGuidance = {
  "pass-change":
    "A change to this pass must finish first. Workspace finishes it by itself. If 'Pass changes' on the pass's administration page lists dates, check those bookings in Dotypos. If the change stays unfinished, ask the developers.",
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

const formatHeldPassChange = ({
  passId,
  product,
  change,
  requestedAt,
  lastAttemptAt,
  isBeingUndone,
  days,
  undecidedBookings,
}: AdministrationHeldPassChangeType) => [
  [
    passId,
    product,
    change,
    `requested ${requestedAt}`,
    lastAttemptAt ? `last tried ${lastAttemptAt}` : "not tried yet",
  ].join("\t"),
  isBeingUndone
    ? "\tThe change couldn't be made and is being undone."
    : "\tWorkspace is still making the change.",
  ...(days.length > 0
    ? [`\tCheck these days' bookings in Dotypos: ${days.join(", ")}`]
    : []),
  ...undecidedBookings.map(
    ({ reservationId, day }) =>
      `\t${day}: this booking was cancelled in Dotypos, but Workspace can't tell whether that was before the day ended. If it was, the customer keeps the entry. Answer with: dhw reservations cancel ${reservationId} --cancelled-in-time yes|no`
  ),
];

const heldChangesCommand = Command.make("held-changes", {}, () =>
  runAuthenticatedCommand((api, accessToken, json) =>
    Effect.gen(function* () {
      const held = yield* api.listHeldPassChanges(accessToken);
      if (json) {
        yield* Console.log(JSON.stringify(held));
        return;
      }
      yield* Console.log(
        [
          `Pass changes held up: ${held.total}`,
          ...held.changes.flatMap(formatHeldPassChange),
          ...(held.total > 0
            ? [
                "Workspace keeps trying each change and finishes or undoes it by itself. A booking Dotypos never confirmed is given up after a day. If Dotypos has two bookings for one day, the change waits until you cancel one of them there. If a change stays longer, ask the developers.",
              ]
            : []),
          `Unpaid or cancelled Unlimited passes that still have bookings: ${held.unreleased.total}`,
          ...held.unreleased.passes.flatMap(formatUnreleasedPass),
        ].join("\n")
      );
    })
  )
).pipe(
  Command.withDescription(
    "List held-up pass changes and ended passes that still have bookings, and which days to check"
  )
);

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
  "See held-up pass changes and withdrawals, and retry withdrawals",
  defineDhwOperationBindings({
    "administration.listHeldPassChanges": heldChangesCommand,
    "administration.listHeldPassWithdrawals": heldWithdrawalsCommand,
    "administration.retryPassWithdrawal": retryWithdrawalCommand,
  })
);
