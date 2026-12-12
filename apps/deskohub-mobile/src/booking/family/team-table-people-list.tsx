import { Option } from "effect";
import Plus from "lucide-react-native/icons/plus";
import X from "lucide-react-native/icons/x";

import { StyleSheet, View } from "react-native";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { CheckboxRow } from "../../ui/checkbox";
import { Button, TextField } from "../../ui/controls";
import { IconButton } from "../../ui/icon-button";
import { ListGroup } from "../../ui/list";
import { listRowLayout } from "../../ui/list-row-layout";
import { PersonRow } from "../../ui/person-row";
import { Text } from "../../ui/text";
import { space } from "../../ui/tokens";
import {
  type TableGuest,
  type TablePeople,
  tableHeadcount,
} from "../selection/team-table-people";
import type { OfficeContact } from "./office-booking-model";

export function TeamTablePeopleList({
  people,
  contact,
  maximumSeats,
  errors,
  onChange,
  locale,
}: {
  readonly people: TablePeople;
  readonly contact: Option.Option<OfficeContact>;
  readonly maximumSeats: number;
  readonly errors: ReadonlyMap<number, "invalid" | "duplicate">;
  readonly onChange: (people: TablePeople) => void;
  readonly locale: AppLocale;
}) {
  const you = Option.getOrUndefined(contact);
  const count = tableHeadcount(people);
  const update = (guest: TableGuest) =>
    onChange({
      ...people,
      guests: people.guests.map((current) =>
        current.id === guest.id ? guest : current
      ),
    });
  return (
    <ListGroup>
      {people.contactAttends && you && (
        <PersonRow
          key="you"
          email={you.email}
          {...(you.name !== undefined && { name: you.name })}
          you={m.booking_office_person_you({}, { locale })}
          action={
            <IconButton
              icon={X}
              disabled={count <= 1}
              label={m.booking_office_person_remove_you({}, { locale })}
              onPress={() => onChange({ ...people, contactAttends: false })}
            />
          }
        />
      )}
      {people.guests.map((guest, index) => {
        const number = index + 1;
        const label = m.booking_team_table_guest_label({ number }, { locale });
        const error = errors.get(guest.id);
        let message: string | undefined;
        if (error === "duplicate")
          message = m.reservations_table_invitee_duplicate({}, { locale });
        else if (error && guest.email.length > 0)
          message = m.booking_office_person_email_invalid({}, { locale });
        return (
          <View key={guest.id} style={[listRowLayout.row, styles.guest]}>
            <View style={styles.heading}>
              <Text variant="bodyStrong" style={listRowLayout.text}>
                {label}
              </Text>
              <IconButton
                icon={X}
                disabled={count <= 1}
                label={m.booking_team_table_remove_guest(
                  { number },
                  { locale }
                )}
                onPress={() =>
                  onChange({
                    ...people,
                    guests: people.guests.filter((row) => row.id !== guest.id),
                  })
                }
              />
            </View>
            {!guest.letInByBooker && (
              <TextField
                label={`${label} — ${m.booking_office_person_email_label({}, { locale })}`}
                labelHidden
                placeholder={m.booking_office_person_email_label(
                  {},
                  { locale }
                )}
                value={guest.email}
                onChangeText={(email) => update({ ...guest, email })}
                keyboardType="email-address"
                inputMode="email"
                autoCapitalize="none"
                autoComplete="email"
                textContentType="emailAddress"
                maxLength={255}
                error={message}
              />
            )}
            <CheckboxRow
              label={m.booking_team_table_let_person_in({}, { locale })}
              checked={guest.letInByBooker}
              onChange={(letInByBooker) => update({ ...guest, letInByBooker })}
            />
          </View>
        );
      })}
      {count < maximumSeats && (
        <View key="add" style={[listRowLayout.row, styles.guest]}>
          <Button
            variant="secondary"
            icon={Plus}
            label={m.booking_team_table_add_person({}, { locale })}
            onPress={() =>
              onChange({
                ...people,
                guests: [
                  ...people.guests,
                  {
                    id: (people.guests.at(-1)?.id ?? -1) + 1,
                    email: "",
                    letInByBooker: false,
                  },
                ],
              })
            }
          />
          {!people.contactAttends && you && (
            <Button
              variant="text"
              icon={Plus}
              label={m.booking_office_person_add_yourself({}, { locale })}
              onPress={() => onChange({ ...people, contactAttends: true })}
            />
          )}
        </View>
      )}
    </ListGroup>
  );
}
const styles = StyleSheet.create({
  guest: { alignItems: "stretch", flexDirection: "column", gap: space.sm },
  heading: { flexDirection: "row", alignItems: "center" },
});
