import { type Locale, m } from "@/features/i18n";
import { getMeetingRoomReservationPath } from "@/features/reservation/routes";

/** The room the TTRPG page offers. It is the meeting room and books as one. */
export const getTtrpgRoom = (locale: Locale) => ({
  eyebrow: m.ttrpgRoomWorkspaceRoomLabel({}, { locale }),
  title: m.ttrpgRoomWorkspaceChoiceTitle({}, { locale }),
  seats: m.ttrpgRoomWorkspaceCapacity({}, { locale }),
  description: m.ttrpgRoomWorkspaceChoiceText({}, { locale }),
  href: getMeetingRoomReservationPath(locale),
  cta: m.ttrpgRoomWorkspaceCta({}, { locale }),
});
