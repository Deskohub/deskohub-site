/** The event fields shared by the app's share sheet and website download. */
export interface BookingCalendarEvent {
  readonly uid: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly location?: string;
}

const escapeText = (text: string) =>
  text.replace(/[\\;,]/g, (char) => `\\${char}`).replace(/\r\n?|\n/g, "\\n");

const utcStamp = (instant: string) =>
  new Date(instant)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");

/** Fold iCalendar lines at 75 UTF-8 octets without splitting a character. */
const fold = (line: string) => {
  const chunks: Array<string> = [];
  let chunk = "";
  let octets = 0;
  const encoder = new TextEncoder();

  for (const character of line) {
    const size = encoder.encode(character).byteLength;
    if (octets + size > 75) {
      chunks.push(chunk);
      chunk = ` ${character}`;
      octets = 1 + size;
    } else {
      chunk += character;
      octets += size;
    }
  }
  chunks.push(chunk);
  return chunks.join("\r\n");
};

/** Serialize one booking as an iCalendar event in UTC. */
export const bookingCalendarFile = (
  event: BookingCalendarEvent,
  now: string
): string =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Deskohub//Workspace//EN",
    "BEGIN:VEVENT",
    `UID:${escapeText(event.uid)}@deskohub-workspace`,
    `DTSTAMP:${utcStamp(now)}`,
    `DTSTART:${utcStamp(event.start)}`,
    `DTEND:${utcStamp(event.end)}`,
    `SUMMARY:${escapeText(event.title)}`,
    ...(event.location === undefined
      ? []
      : [`LOCATION:${escapeText(event.location)}`]),
    "END:VEVENT",
    "END:VCALENDAR",
  ]
    .map(fold)
    .join("\r\n")
    .concat("\r\n");
