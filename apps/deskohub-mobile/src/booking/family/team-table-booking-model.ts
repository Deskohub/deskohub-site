import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import type { tableInvitations } from "../selection/team-table-people";
import type { teamTableSelection } from "../selection/team-table-selection";

export const teamTableBlocker = (
  model: ReturnType<typeof teamTableSelection>,
  invitations: ReturnType<typeof tableInvitations>,
  locale: AppLocale
): string | undefined => {
  if (!model.hasAttendee)
    return m.booking_team_table_min_people({}, { locale });
  if (!model.withinCapacity)
    return m.booking_team_table_people_over_capacity({}, { locale });
  if (Array.from(invitations.errors.values()).includes("duplicate"))
    return m.reservations_table_invitee_duplicate({}, { locale });
  if (invitations.errors.size > 0)
    return m.booking_office_person_email_invalid({}, { locale });
  if (!invitations.valid)
    return m.booking_team_table_recipient_required({}, { locale });
  if (model.starts.length > 0 && model.selection === undefined)
    return m.booking_team_table_times_unavailable({}, { locale });
  return undefined;
};
