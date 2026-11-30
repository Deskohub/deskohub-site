import type { CalendarPreviewInputType as CalendarPreviewInput } from "@deskohub/workspace-admin-api";
import { Layer } from "effect";
import { CalendarExpressionPhrasing } from "../automation/automation-calendar-preview";
import {
  type CalendarExpressionUsage,
  describeCalendarExpression,
} from "./calendar-expression-phrases";

/** A trigger reads as a schedule: it names when each period starts. */
const phrasedUsage = {
  trigger: "schedule",
  wait: "wait",
} as const satisfies Record<
  CalendarPreviewInput["usage"],
  CalendarExpressionUsage
>;

/** Phrases previews with the app's Paraglide admin copy. */
export const calendarExpressionPhrasingLayer = Layer.succeed(
  CalendarExpressionPhrasing,
  {
    describe: ({ expression, usage, locale }) =>
      describeCalendarExpression(expression, phrasedUsage[usage], locale),
  }
);
