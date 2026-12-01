/** Message functions that spell out a count of whole hours or minutes. */
export type HoursAndMinutesMessages = {
  readonly hours: (count: number) => string;
  readonly minutes: (count: number) => string;
};

/**
 * Spells out a duration in hours, adding minutes only for a remainder
 * (for example, "2 hrs", "1 hr 30 min", or "45 min" in `en-US`). The caller
 * passes its own catalog's messages, so plural rules stay in the catalogs
 * and the helper needs no `Intl.DurationFormat`, which Hermes lacks.
 */
export const formatHoursAndMinutes = (
  totalMinutes: number,
  messages: HoursAndMinutesMessages
): string => {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return messages.minutes(minutes);
  if (minutes === 0) return messages.hours(hours);
  return `${messages.hours(hours)} ${messages.minutes(minutes)}`;
};
