import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { openContactPage } from "../../routing/open-contact-page";

/**
 * Opens the contact form with a message that names the booking. The form is
 * filled in through the page's address, so it carries only the booking's
 * reference, never the customer's name or email.
 */
export const openBookingContact = (reference: string, locale: AppLocale) =>
  openContactPage({
    message: m.reservations_contact_message({ reference }, { locale }),
  });
