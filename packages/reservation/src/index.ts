/** A day of the week, Sunday first, as `Date.prototype.getDay` numbers it. */
type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

const weekdayByShortName = new Map<string, Weekday>([
  ["Sun", 0],
  ["Mon", 1],
  ["Tue", 2],
  ["Wed", 3],
  ["Thu", 4],
  ["Fri", 5],
  ["Sat", 6],
]);

export function getLocalTimeInTimezone(
  date: Date,
  timezone: string
): {
  dayOfWeek: Weekday;
  hours: number;
  minutes: number;
  timeString: string;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const weekdayPart = parts.find((part) => part.type === "weekday");
  const hourPart = parts.find((part) => part.type === "hour");
  const minutePart = parts.find((part) => part.type === "minute");

  if (!weekdayPart || !hourPart || !minutePart) {
    throw new Error("Failed to parse reservation datetime components");
  }

  const dayOfWeek = weekdayByShortName.get(weekdayPart.value) ?? 0;
  const hours = Number.parseInt(hourPart.value, 10);
  const minutes = Number.parseInt(minutePart.value, 10);
  const timeString = `${hourPart.value}:${minutePart.value}`;

  return { dayOfWeek, hours, minutes, timeString };
}

export {
  type BookingCalendarEvent,
  bookingCalendarFile,
} from "./calendar-file";
