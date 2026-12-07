import type { CalendarPreviewInputType as CalendarPreviewInput } from "@deskohub/workspace-admin-api";
import {
  type CalendarExpressionUsage,
  describeCalendarExpression,
} from "@deskohub/workspace-domain/features/email-campaigns/admin/calendar-expression-phrases";
import { CalendarExpressionPhrasing } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-calendar-preview";
import { Layer } from "effect";

/** A trigger reads as a schedule: it names when each period starts. */
const phrasedUsage = {
  trigger: "schedule",
  wait: "wait",
} as const satisfies Record<
  CalendarPreviewInput["usage"],
  CalendarExpressionUsage
>;

/** Phrases previews with the Paraglide admin copy. */
export const calendarExpressionPhrasingLayer = Layer.succeed(
  CalendarExpressionPhrasing,
  {
    describe: ({ expression, usage, locale }) =>
      describeCalendarExpression(expression, phrasedUsage[usage], locale),
  }
);
