import { Option } from "effect";
import Plus from "lucide-react-native/icons/plus";
import X from "lucide-react-native/icons/x";

import { StyleSheet, View } from "react-native";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { CheckboxRow } from "../../ui/checkbox";
import { Button, TextField } from "../../ui/controls";
import { fieldFrameStyles } from "../../ui/field";
import { IconButton } from "../../ui/icon-button";
import { ListGroup } from "../../ui/list";
import { listRowLayout } from "../../ui/list-row-layout";
import { PersonRow } from "../../ui/person-row";
import { Skeleton, SkeletonGroup, SkeletonRow } from "../../ui/skeleton";
import { Text } from "../../ui/text";
import { radius, space, touchTarget } from "../../ui/tokens";
import {
  type TableGuest,
  type TablePeople,
  tableHeadcount,
} from "../selection/team-table-people";
import type { ReservationBookingContact } from "./office-booking-model";

export function TeamTablePeopleList({
  people,
  contact,
  maximumSeats,
  errors,
  onChange,
  locale,
}: {
  readonly people: TablePeople;
  readonly contact: Option.Option<ReservationBookingContact>;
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
            <CheckboxRow
              nested
              label={m.booking_team_table_needs_pin({}, { locale })}
              checked={guest.needsOwnPin}
              onChange={(needsOwnPin) => update({ ...guest, needsOwnPin })}
            />
            {guest.needsOwnPin && (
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
          </View>
        );
      })}
      {count < maximumSeats && (
        <View
          key="add"
          style={[listRowLayout.row, styles.guest, styles.actions]}
        >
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
                    needsOwnPin: true,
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

export function TeamTablePeopleSkeleton({
  contact,
  locale,
  seats,
}: {
  readonly locale: AppLocale;
  readonly seats: number;
  readonly contact: Option.Option<ReservationBookingContact>;
}) {
  const you = Option.getOrUndefined(contact);
  return (
    <SkeletonGroup label={m.account_loading({}, { locale })}>
      <ListGroup>
        {you ? (
          <PersonRow
            key="you"
            {...you}
            you={m.booking_office_person_you({}, { locale })}
            action={
              <View style={styles.actionPlaceholder}>
                <Skeleton width={18} height={18} />
              </View>
            }
          />
        ) : (
          <View key="you" style={listRowLayout.withDescription}>
            <SkeletonRow />
          </View>
        )}
        {Array.from({ length: seats - 1 }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed guest placeholders
          <View key={index} style={[listRowLayout.row, styles.guest]}>
            <View style={styles.placeholderRow}>
              <Skeleton width="24%" height={16} />
            </View>
            <View style={[styles.placeholderRow, styles.pinPlaceholder]}>
              <Skeleton width={22} height={22} radius={radius.checkbox} />
              <Text variant="body" style={listRowLayout.text}>
                {m.booking_team_table_needs_pin({}, { locale })}
              </Text>
            </View>
            <Skeleton
              width="100%"
              height={fieldFrameStyles.base.minHeight}
              radius={radius.field}
            />
          </View>
        ))}
        <View key="add" style={listRowLayout.row}>
          <Skeleton width="100%" height={50} radius={radius.pill} />
        </View>
      </ListGroup>
    </SkeletonGroup>
  );
}

const styles = StyleSheet.create({
  actionPlaceholder: {
    width: touchTarget,
    height: touchTarget,
    alignItems: "center",
    justifyContent: "center",
  },
  pinPlaceholder: {
    alignItems: "flex-start",
    paddingVertical: space.xs,
    gap: listRowLayout.row.gap,
  },
  placeholderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: touchTarget,
  },
  guest: { alignItems: "stretch", flexDirection: "column", gap: 0 },
  actions: { gap: space.sm },
  heading: { flexDirection: "row", alignItems: "center" },
});
