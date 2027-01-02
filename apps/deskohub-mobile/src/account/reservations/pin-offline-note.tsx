import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { useEmailLinkText } from "../../ui/email-link";
import { Text } from "../../ui/text";
import { useWithdrawalEmail } from "./withdrawal-email";

/**
 * In the PIN button's place while the server can't be reached: the PIN is
 * never kept on the phone, so this says what it takes and how to reach us.
 */
export function PinOfflineNote() {
  const locale = useAppLocale();
  const text = useEmailLinkText(
    m.reservations_pin_offline_help({}, { locale }),
    useWithdrawalEmail()
  );
  return <Text variant="bodySmall" tone="default" {...text} />;
}
