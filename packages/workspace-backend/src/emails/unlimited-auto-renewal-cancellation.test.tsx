import { describe, expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { formatReservationDisplayDateTime } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { renderToStaticMarkup } from "react-dom/server";
import { render } from "react-email";
import {
  UnlimitedAutoRenewalCancellationEmail,
  unlimitedAutoRenewalCancellationEmailSubject,
} from "./unlimited-auto-renewal-cancellation";

const orderId = orderIdSchema.make("11111111-1111-4111-8111-111111111111");
const cancelledAt = Temporal.Instant.from("2026-12-20T22:45:00Z"); // 23:45 Europe/Prague (CET)
const lastPaidDay = plainDateStringSchema.make("2026-12-30");

describe("UnlimitedAutoRenewalCancellationEmail", () => {
  test.each(supportedLocales)(
    "renders HTML and plain text with Prague timestamp, order reference, and final paid day in %s",
    async (locale) => {
      const props = {
        locale,
        orderId,
        cancelledAt,
        lastPaidDay,
        chargeUnderWay: false,
      };
      const [html, text] = await Promise.all([
        render(<UnlimitedAutoRenewalCancellationEmail {...props} />),
        render(<UnlimitedAutoRenewalCancellationEmail {...props} />, {
          plainText: true,
        }),
      ]);

      const subject = unlimitedAutoRenewalCancellationEmailSubject({ locale });
      const formattedTimestamp = formatReservationDisplayDateTime(
        cancelledAt,
        locale
      );
      const formattedLastDay = formatPlainDate({
        date: Temporal.PlainDate.from(lastPaidDay),
        locale,
      });

      expect(html).toContain(`lang="${locale}"`);
      expect(html).toContain(subject);
      expect(html).toContain(orderId);
      expect(html).toContain(formattedTimestamp);
      expect(html).toContain(formattedLastDay);

      expect(text.toLocaleLowerCase(locale)).toContain(
        subject.toLocaleLowerCase(locale)
      );
      expect(text).toContain(orderId);
      expect(text).toContain(formattedTimestamp);
      expect(text).toContain(formattedLastDay);
    }
  );

  test.each(supportedLocales)(
    "says that a charge already under way still counts in %s",
    async (locale) => {
      const visible = async (chargeUnderWay: boolean) => {
        const html = await render(
          <UnlimitedAutoRenewalCancellationEmail
            locale={locale}
            orderId={orderId}
            cancelledAt={cancelledAt}
            lastPaidDay={lastPaidDay}
            chargeUnderWay={chargeUnderWay}
          />
        );
        const copy = m.unlimitedAutoRenewalCancelledUnderWayEmailBody(
          {},
          { locale }
        );
        return html.includes(renderToStaticMarkup(copy));
      };
      expect(await visible(true)).toBe(true);
      expect(await visible(false)).toBe(false);
    }
  );
});
