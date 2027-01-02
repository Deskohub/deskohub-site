import Interpolate from "@doist/react-interpolate";
import Lock from "lucide-react-native/icons/lock";
import type { ReactNode } from "react";
import { StyleSheet } from "react-native";
import type { AppLocale } from "../i18n/app-locale";
import { m } from "../i18n/messages";
import { openContactPage } from "../routing/open-contact-page";
import { Text } from "../ui/text";
import { ChooseNote } from "./purchase/choose/choose-cards";

const contactLink = (label: ReactNode) => (
  <Text role="link" style={styles.link} onPress={() => openContactPage()}>
    {label}
  </Text>
);

/** What a day booked with an Entry pack allows, with a link to contact us. */
export function EntryPackBookingRule({
  locale,
}: {
  readonly locale: AppLocale;
}) {
  return (
    <ChooseNote icon={Lock}>
      <Interpolate
        string={m.booking_pass_final_dates({}, { locale })}
        mapping={{ contact: contactLink }}
      />
    </ChooseNote>
  );
}

const styles = StyleSheet.create({
  // The link keeps the sentence's font and colour; only the underline marks it.
  link: { textDecorationLine: "underline" },
});
