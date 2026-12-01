import type {
  CalendarExpressionType as CalendarExpression,
  CalendarPreviewType as CalendarPreview,
  CalendarPreviewInputType as CalendarPreviewInput,
} from "@deskohub/workspace-admin-api";
import { Context, Effect, Option } from "effect";
import {
  calendarFrequency,
  nextStart,
  nextStartWithinHorizon,
} from "../../../shared/utils/calendar-expression";
import { currentInstant } from "../../../shared/utils/temporal";
import { ensureScheduleOnTicks } from "./automation-flow";

/**
 * Phrases a calendar expression as a sentence for an administrator. The
 * phrase table is admin copy that stays with the app, so the preview asks
 * for it through this port instead of importing it.
 */
export class CalendarExpressionPhrasing extends Context.Service<
  CalendarExpressionPhrasing,
  {
    readonly describe: (
      input: CalendarPreviewInput
    ) => CalendarPreview["description"];
  }
>()("@deskohub-workspace/email-campaigns/CalendarExpressionPhrasing") {}

/** Period starts a preview lists. */
const previewedStarts = 5;

/**
 * How a schedule trigger or a wait step would read an expression: its
 * sentence in the requested locale, its next five period starts after now,
 * and how often it can fire. An expression without a start in the next
 * eight years fails `CalendarExpressionNeverOccurs`, and a trigger off the
 * engine's ticks fails `AutomationScheduleMinutesNotAllowed`, as saving the
 * flow would.
 */
export const previewCalendarExpression = Effect.fn(
  "AutomationCalendar.preview"
)(function* (input: CalendarPreviewInput) {
  const { expression, usage } = input;
  if (usage === "trigger") {
    yield* ensureScheduleOnTicks(expression);
  }
  const phrasing = yield* CalendarExpressionPhrasing;
  const now = yield* currentInstant;
  const first = yield* nextStart(expression, now);
  const preview: CalendarPreview = {
    description: phrasing.describe(input),
    nextStarts: successiveStarts(expression, first).map((start) =>
      start.toString()
    ),
    frequency: calendarFrequency(expression),
  };
  return preview;
});

/**
 * `first` and the starts that follow it, up to the preview's count; fewer
 * when the next start lies beyond the horizon.
 */
const successiveStarts = (
  expression: CalendarExpression,
  first: Temporal.Instant
) => {
  const starts = [first];
  for (
    let next = nextStartWithinHorizon(expression, first);
    starts.length < previewedStarts && Option.isSome(next);
    next = nextStartWithinHorizon(expression, next.value)
  ) {
    starts.push(next.value);
  }
  return starts;
};
