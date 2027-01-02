import { describe, expect, test } from "bun:test";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { locales } from "@deskohub/i18n/paraglide/runtime";
import { testEmailAddress } from "@deskohub/test-email";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { formatReservationDisplayDateTimeRange } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { formatMoney } from "@deskohub/workspace-domain/shared/money/money";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { render } from "react-email";
import { reservationEmailDetails } from "./_components/reservation-email-details";
import {
  contactBusinessPreviewProps,
  createCustomerReservationPreviewProps,
  createReservationAuthorPreviewProps,
  createReservationCancellationPreviewProps,
  createReservationNotificationPreviewProps,
  createReservationRestorationPreviewProps,
  invoiceCancellationNoticePreviewProps,
  invoiceDeliveryPreviewProps,
} from "./_fixtures/preview-props";
import { ContactBusinessEmail } from "./contact-business";
import { ContactConfirmationEmail } from "./contact-confirmation";
import { CustomerReservationEmail } from "./customer-reservation";
import { EntryPackGiftInvitationEmail } from "./entry-pack-gift-invitation";
import { EntryPackPurchaseEmail } from "./entry-pack-purchase";
import {
  InvoiceCancellationNoticeEmail,
  type InvoiceCancellationNoticeEmailProps,
} from "./invoice-cancellation-notice";
import {
  InvoiceDeliveryEmail,
  type InvoiceDeliveryEmailProps,
  invoiceDeliveryEmailTitle,
} from "./invoice-delivery";
import { ReservationAuthorEmail } from "./reservation-author";
import { ReservationCancellationEmail } from "./reservation-cancellation";
import {
  ReservationNotificationEmail,
  reservationNotificationEmailSubject,
} from "./reservation-notification";
import {
  ReservationRestorationEmail,
  reservationRestorationEmailSubject,
} from "./reservation-restoration";
import { UnlimitedAutoRenewalCancellationEmail } from "./unlimited-auto-renewal-cancellation";
import { UnlimitedAutoRenewalReminderEmail } from "./unlimited-auto-renewal-reminder";
import { UnlimitedRenewalFailureEmail } from "./unlimited-renewal-failure";

describe("Workspace React Email templates", () => {
  test("renders the author confirmation with only its status link", async () => {
    const html = await render(
      <ReservationAuthorEmail {...createReservationAuthorPreviewProps()} />
    );

    expect(html).toContain(
      `href="${createReservationAuthorPreviewProps().statusUrl}"`
    );
    expect(html).toContain(
      createReservationAuthorPreviewProps().reservation.placement.table.name
    );
    expect(html).not.toContain("accessToken");
    expect(html).not.toContain(
      createCustomerReservationPreviewProps().network.password
    );
  });
});

const czechThenEnglish = ["cs-CZ", "en-US"] as const satisfies Locale[];

describe("contact emails", () => {
  test("write the staff notification in the staff locale", async () => {
    const html = await render(
      <ContactBusinessEmail {...contactBusinessPreviewProps} />
    );

    expect(html).toContain(`lang="${staffLocale}"`);
    expect(html).toContain(contactBusinessPreviewProps.name);
    expect(html).toContain(contactBusinessPreviewProps.email);
  });

  test("list the phone only when the visitor gave one", async () => {
    const { phone, ...withoutPhone } = contactBusinessPreviewProps;
    const [withPhoneText, withoutPhoneText] = await Promise.all([
      render(<ContactBusinessEmail {...contactBusinessPreviewProps} />, {
        plainText: true,
      }),
      render(<ContactBusinessEmail {...withoutPhone} />, { plainText: true }),
    ]);

    expect(withPhoneText).toContain(phone);
    expect(withoutPhoneText).not.toContain(phone);
  });

  test("quote the visitor's message line by line in their locale", async () => {
    const message = "First line\nSecond line";
    const [czech, english] = await Promise.all(
      czechThenEnglish.map((locale) =>
        render(<ContactConfirmationEmail locale={locale} message={message} />)
      )
    );

    expect(czech).toContain('lang="cs-CZ"');
    expect(english).toContain('lang="en-US"');
    expect(english).toContain("First line<br/>Second line");
  });
});

describe("invoice delivery email", () => {
  const manualInvoice = (requestsPayment: boolean) =>
    ({
      ...invoiceDeliveryPreviewProps,
      invoice: { source: "manual", requestsPayment },
    }) satisfies InvoiceDeliveryEmailProps;

  test("writes the customer copy in the invoice's locale", async () => {
    const [czech, english] = await Promise.all(
      czechThenEnglish.map((locale) =>
        render(
          <InvoiceDeliveryEmail
            {...invoiceDeliveryPreviewProps}
            recipient={{ audience: "customer", locale }}
          />
        )
      )
    );

    expect(czech).toContain('lang="cs-CZ"');
    expect(english).toContain('lang="en-US"');
  });

  test("writes the staff copy in the staff locale", async () => {
    const html = await render(
      <InvoiceDeliveryEmail
        {...invoiceDeliveryPreviewProps}
        recipient={{ audience: "internal" }}
      />
    );

    expect(html).toContain(`lang="${staffLocale}"`);
    expect(html).toContain(invoiceDeliveryPreviewProps.invoiceNumber);
  });

  test("asks a manual invoice's customer for payment only when it is due", async () => {
    const [requested, settled] = await Promise.all([
      render(<InvoiceDeliveryEmail {...manualInvoice(true)} />, {
        plainText: true,
      }),
      render(<InvoiceDeliveryEmail {...manualInvoice(false)} />, {
        plainText: true,
      }),
    ]);

    expect(requested).toContain("with payment details is attached");
    expect(settled).toContain(
      `Invoice ${invoiceDeliveryPreviewProps.invoiceNumber} is attached`
    );
    expect(settled).not.toContain("payment details");
  });

  test("states the credited amount and remaining due or paid amount when partial credits exist", async () => {
    const [unpaid, paid] = await Promise.all([
      render(
        <InvoiceDeliveryEmail
          {...manualInvoice(true)}
          creditSummary={{
            creditNoteNumbers: ["WS-OD-2026-000001"],
            creditedAmount: "CZK 300.00",
            remainingAmount: "CZK 700.00",
            paid: false,
          }}
        />,
        { plainText: true }
      ),
      render(
        <InvoiceDeliveryEmail
          {...manualInvoice(false)}
          creditSummary={{
            creditNoteNumbers: ["WS-OD-2026-000001"],
            creditedAmount: "CZK 300.00",
            remainingAmount: "CZK 700.00",
            paid: true,
          }}
        />,
        { plainText: true }
      ),
    ]);

    expect(unpaid).toContain("WS-OD-2026-000001");
    expect(unpaid).toContain("CZK 300.00");
    expect(unpaid).toContain("Amount due: CZK 700.00");
    expect(paid).toContain("WS-OD-2026-000001");
    expect(paid).toContain("CZK 300.00");
    expect(paid).toContain("Total paid: CZK 700.00");
    expect(paid).not.toContain("payment details");
  });

  test("names the order of a reservation invoice", async () => {
    const html = await render(
      <InvoiceDeliveryEmail {...invoiceDeliveryPreviewProps} />
    );

    expect(html).toContain(invoiceDeliveryPreviewProps.invoice.orderId);
  });

  test.each(locales)(
    "shows payment details and a payment-due subject for due manual invoices while keeping paid invoices unchanged (%s)",
    async (locale) => {
      const paymentDetails = {
        amountDue: "1 450 Kč",
        dueDate: "28. 1. 2027",
        variableSymbol: "2027000014",
      };
      const dueProps = {
        invoiceNumber: "WS-FV-2027-000014",
        invoice: {
          source: "manual" as const,
          requestsPayment: true,
          paymentDetails,
        },
        recipient: { audience: "customer" as const, locale },
      };
      const paidProps = {
        invoiceNumber: "WS-FV-2027-000014",
        invoice: {
          source: "manual" as const,
          requestsPayment: false,
        },
        recipient: { audience: "customer" as const, locale },
      };

      const dueSubject = invoiceDeliveryEmailTitle(dueProps);
      const paidSubject = invoiceDeliveryEmailTitle(paidProps);
      expect(dueSubject).toContain(dueProps.invoiceNumber);
      expect(dueSubject).not.toBe(paidSubject);

      const [dueHtml, dueText, paidText] = await Promise.all([
        render(<InvoiceDeliveryEmail {...dueProps} />),
        render(<InvoiceDeliveryEmail {...dueProps} />, { plainText: true }),
        render(<InvoiceDeliveryEmail {...paidProps} />, { plainText: true }),
      ]);
      for (const fact of [
        paymentDetails.amountDue,
        paymentDetails.dueDate,
        paymentDetails.variableSymbol,
      ]) {
        expect(dueHtml).toContain(fact);
        expect(dueText).toContain(fact);
        expect(paidText).not.toContain(fact);
      }
    }
  );
});

describe("invoice cancellation notice email", () => {
  const notice = (
    overrides: Partial<InvoiceCancellationNoticeEmailProps> = {}
  ): InvoiceCancellationNoticeEmailProps => ({
    ...invoiceCancellationNoticePreviewProps,
    ...overrides,
  });
  const nothingDue = {
    settlement: "nothing_due",
    total: "-450.00",
    currency: "CZK",
  } as const;

  test("writes the customer copy in the document's locale", async () => {
    const [czech, english] = await Promise.all(
      czechThenEnglish.map((locale) =>
        render(
          <InvoiceCancellationNoticeEmail
            {...notice({ recipient: { audience: "customer", locale } })}
          />
        )
      )
    );

    expect(czech).toContain('lang="cs-CZ"');
    expect(english).toContain('lang="en-US"');
  });

  test("writes the staff copy in the staff locale", async () => {
    const html = await render(
      <InvoiceCancellationNoticeEmail
        {...notice({ recipient: { audience: "internal" } })}
      />
    );

    expect(html).toContain(`lang="${staffLocale}"`);
  });

  test("names the cancelled invoice and its corrective document for every audience and source", async () => {
    const variants = [
      notice(),
      notice({ invoice: { source: "manual" } }),
      notice({ recipient: { audience: "internal" } }),
      notice({
        invoice: { source: "manual" },
        recipient: { audience: "internal" },
      }),
    ];
    const rendered = await Promise.all(
      variants.map((props) =>
        render(<InvoiceCancellationNoticeEmail {...props} />, {
          plainText: true,
        })
      )
    );

    for (const text of rendered) {
      expect(text).toContain(
        invoiceCancellationNoticePreviewProps.invoiceNumber
      );
      expect(text).toContain(
        invoiceCancellationNoticePreviewProps.documentNumber
      );
    }
    expect(new Set(rendered).size).toBe(variants.length);
  });

  test("names the order of a reservation invoice", async () => {
    const html = await render(<InvoiceCancellationNoticeEmail {...notice()} />);

    expect(html).toContain(
      invoiceCancellationNoticePreviewProps.invoice.orderId
    );
  });

  test("tells the customer whether money comes back, and never staff", async () => {
    const [refund, settled, staffRefund, staffSettled] = await Promise.all(
      [
        notice(),
        notice({ settlement: nothingDue }),
        notice({ recipient: { audience: "internal" } }),
        notice({ settlement: nothingDue, recipient: { audience: "internal" } }),
      ].map((props) =>
        render(<InvoiceCancellationNoticeEmail {...props} />, {
          plainText: true,
        })
      )
    );

    expect(refund).not.toBe(settled);
    expect(staffRefund).toBe(staffSettled);
  });
});

describe("reservation emails", () => {
  test("write the customer confirmation in the customer's locale", async () => {
    const [czech, english] = await Promise.all(
      czechThenEnglish.map((locale) =>
        render(
          <CustomerReservationEmail
            {...createCustomerReservationPreviewProps()}
            locale={locale}
          />
        )
      )
    );

    expect(czech).toContain('lang="cs-CZ"');
    expect(english).toContain('lang="en-US"');
  });

  test("head an overnight stay's confirmation with its start and end", async () => {
    const overnight = {
      ...createCustomerReservationPreviewProps().reservation,
      reservationDetails: {
        kind: "cowork",
        entryTier: "reserved-desk",
        coffee: true,
      },
      reservedFrom: Temporal.Instant.from("2026-06-12T10:00:00Z"),
      reservedUntil: Temporal.Instant.from("2026-06-13T10:00:00Z"),
    } as const;
    const stay = formatReservationDisplayDateTimeRange(
      overnight.reservedFrom,
      overnight.reservedUntil,
      "en-US"
    );
    const [overnightEmail, dayEmail] = await Promise.all([
      render(
        <CustomerReservationEmail
          {...createCustomerReservationPreviewProps()}
          reservation={overnight}
        />
      ),
      render(
        <CustomerReservationEmail
          {...createCustomerReservationPreviewProps()}
        />
      ),
    ]);

    expect(overnightEmail).toContain(stay);
    expect(dayEmail).not.toContain(stay);
  });

  test("link the customer confirmation to its access page and invoice", async () => {
    const html = await render(
      <CustomerReservationEmail {...createCustomerReservationPreviewProps()} />
    );

    expect(html).toContain(
      `href="${createCustomerReservationPreviewProps().accessUrl}"`
    );
    expect(html).toContain(
      `href="${createCustomerReservationPreviewProps().invoiceUrl}"`
    );
  });

  test("show the Wi-Fi and its QR code only when the customer gets them", async () => {
    const { network, ...withoutNetwork } =
      createCustomerReservationPreviewProps();
    const [withNetwork, withoutNetworkHtml] = await Promise.all([
      render(
        <CustomerReservationEmail
          {...createCustomerReservationPreviewProps()}
        />
      ),
      render(<CustomerReservationEmail {...withoutNetwork} />),
    ]);

    const qrImageSrc = network.qrImageSrc.replaceAll("&", "&amp;");

    expect(withNetwork).toContain(network.password);
    expect(withNetwork).toContain(`src="${qrImageSrc}"`);
    expect(withoutNetworkHtml).not.toContain(network.password);
    expect(withoutNetworkHtml).not.toContain(qrImageSrc);
  });

  test("show the table only when the reservation has one", async () => {
    const { reservation } = createCustomerReservationPreviewProps();
    const tableName = "Window desk A";
    const [assigned, unplaced] = await Promise.all([
      render(
        <CustomerReservationEmail
          {...createCustomerReservationPreviewProps()}
          reservation={{
            ...reservation,
            placement: { table: { mode: "assigned", name: tableName } },
          }}
        />,
        {
          plainText: true,
        }
      ),
      render(
        <CustomerReservationEmail
          {...createCustomerReservationPreviewProps()}
          reservation={{ ...reservation, placement: {} }}
        />,
        { plainText: true }
      ),
    ]);

    expect(assigned).toContain(tableName);
    expect(unplaced).not.toContain(tableName);
  });

  test("write the author confirmation in the author's locale", async () => {
    const [czech, english] = await Promise.all(
      czechThenEnglish.map((locale) =>
        render(
          <ReservationAuthorEmail
            {...createReservationAuthorPreviewProps()}
            locale={locale}
          />
        )
      )
    );

    expect(czech).toContain('lang="cs-CZ"');
    expect(english).toContain('lang="en-US"');
  });

  test("write the staff notification in the staff locale", async () => {
    const html = await render(
      <ReservationNotificationEmail
        {...createReservationNotificationPreviewProps()}
      />
    );

    expect(html).toContain(`lang="${staffLocale}"`);
    expect(html).toContain(
      createReservationNotificationPreviewProps().reservation.id
    );
    expect(html).toContain(
      createReservationNotificationPreviewProps().customer.email
    );
  });

  test("list the customer's phone only when they gave one", async () => {
    const { customer } = createReservationNotificationPreviewProps();
    const [withPhone, withoutPhone] = await Promise.all([
      render(
        <ReservationNotificationEmail
          {...createReservationNotificationPreviewProps()}
        />,
        { plainText: true }
      ),
      render(
        <ReservationNotificationEmail
          {...createReservationNotificationPreviewProps()}
          customer={{ ...customer, phone: " " }}
        />,
        { plainText: true }
      ),
    ]);

    expect(withPhone).toContain(customer.phone);
    expect(withoutPhone).not.toContain(customer.phone);
  });

  test.each(locales)(
    "end the returned entry's sentence once, whatever the date ends with (%s)",
    async (locale) => {
      const text = await render(
        <ReservationCancellationEmail
          {...createReservationCancellationPreviewProps()}
          entryLastDay={Temporal.PlainDate.from("2027-03-31")}
          locale={locale}
        />,
        { plainText: true }
      );
      expect(text).not.toContain("..");
    }
  );

  test("write the cancellation in the customer's locale", async () => {
    const [czech, english] = await Promise.all(
      czechThenEnglish.map((locale) =>
        render(
          <ReservationCancellationEmail
            {...createReservationCancellationPreviewProps()}
            locale={locale}
          />
        )
      )
    );

    expect(czech).toContain('lang="cs-CZ"');
    expect(english).toContain('lang="en-US"');
    expect(english).toContain(
      createReservationCancellationPreviewProps().reservation.id
    );
  });

  test.each(locales)(
    "cancellation email includes contact link, booking link, and distinct refund states (%s)",
    async (locale) => {
      const base = createReservationCancellationPreviewProps();
      const statusUrl = `https://workspace.deskohub.cz/${locale}/reservation/status/${base.reservation.id}`;
      const partialAmount = { value: 25000, exponent: 2, currency: "CZK" };
      const variants = [
        { kind: "follow-up" as const },
        { kind: "full" as const },
        { kind: "partial" as const, amount: partialAmount },
        { kind: "none" as const },
      ];
      const rendered = await Promise.all(
        variants.map(async (refund) => {
          const props = { ...base, locale, statusUrl, refund };
          const [html, text] = await Promise.all([
            render(<ReservationCancellationEmail {...props} />),
            render(<ReservationCancellationEmail {...props} />, {
              plainText: true,
            }),
          ]);
          return { refund, html, text };
        })
      );

      for (const { html, text } of rendered) {
        expect(html).toContain(
          `href="mailto:${workspaceSiteConstants.contact.infoEmail}"`
        );
        expect(text).toContain(workspaceSiteConstants.contact.infoEmail);
        expect(html).toContain(`href="${statusUrl}"`);
      }
      expect(new Set(rendered.map((item) => item.text)).size).toBe(
        variants.length
      );
      const partial = rendered[2];
      expect(partial?.text).toContain(formatMoney(partialAmount, locale));
    }
  );

  test("staff notification subject names product and date without customer PII, and body includes price and admin link", async () => {
    const base = createReservationNotificationPreviewProps();
    const price = { value: 89000, exponent: 2, currency: "CZK" };
    const adminUrl = `https://workspace.deskohub.cz/admin/reservations/${base.reservation.id}`;
    const props = { ...base, price, adminUrl };

    const subject = reservationNotificationEmailSubject(props);
    expect(subject).toContain("Profi Workstation");
    expect(subject).not.toContain(base.customer.name);
    if (base.customer.email) expect(subject).not.toContain(base.customer.email);
    if (base.customer.phone) expect(subject).not.toContain(base.customer.phone);
    expect(subject).not.toContain(base.reservation.id);

    const [html, text] = await Promise.all([
      render(<ReservationNotificationEmail {...props} />),
      render(<ReservationNotificationEmail {...props} />, { plainText: true }),
    ]);
    expect(html).toContain(base.customer.name);
    expect(text).toContain(formatMoney(price, staffLocale));
    expect(html).toContain(`href="${adminUrl}"`);
  });

  test("staff notification keeps the paid-amount row with an unavailable notice and admin link when the amount could not be read", async () => {
    const base = createReservationNotificationPreviewProps();
    const adminUrl = `https://workspace.deskohub.cz/admin/reservations/${base.reservation.id}`;
    const props = { ...base, price: undefined, adminUrl };

    const [html, text] = await Promise.all([
      render(<ReservationNotificationEmail {...props} />),
      render(<ReservationNotificationEmail {...props} />, { plainText: true }),
    ]);

    expect(text).toContain(m.withdrawalPaidAmount({}, { locale: staffLocale }));
    expect(html).toContain(`href="${adminUrl}"`);
  });

  test("every pass email template includes a working contact mailto link", async () => {
    const orderId = orderIdSchema.make("01900000-0000-7000-8000-000000000014");
    const validFrom = plainDateStringSchema.make("2027-01-02");
    const validUntil = plainDateStringSchema.make("2027-03-02");
    const amount = { value: 150000, exponent: 2, currency: "CZK" };
    const templates = [
      <EntryPackPurchaseEmail
        earlyStartRequested={false}
        entryCount={5}
        holderEmail={null}
        invoiceRequested={false}
        key="purchase"
        locale="en-US"
        orderId={orderId}
        paidAt={Temporal.Instant.from("2027-01-02T09:30:00Z")}
        quote={{
          product: { kind: "entry-pack", tier: "open-space", size: 5 },
          discountableSubtotal: amount,
          discounts: [],
          totalDiscount: { ...amount, value: 0 },
          discountedSubtotal: amount,
        }}
        statusUrl="https://workspace.deskohub.cz/en-US/reservation/status/test"
        termsUrl="https://workspace.deskohub.cz/en-US/legal/terms-and-conditions"
        tier="open-space"
        validFrom={validFrom}
        validUntil={validUntil}
      />,
      <EntryPackGiftInvitationEmail
        buyerName="Ada"
        claimUrl="https://workspace.deskohub.cz/en-US/auth/sign-in"
        entryCount={5}
        holderEmail={testEmailAddress("holder")}
        key="gift"
        locale="en-US"
        tier="open-space"
        validUntil={validUntil}
      />,
      <UnlimitedAutoRenewalReminderEmail
        amount={amount}
        key="reminder"
        locale="en-US"
        managementUrl="https://workspace.deskohub.cz/en-US/account/passes"
        orderId={orderId}
        renewalOn={validUntil}
      />,
      <UnlimitedAutoRenewalCancellationEmail
        cancelledAt={Temporal.Instant.from("2027-01-12T10:00:00Z")}
        chargeUnderWay={false}
        key="cancel"
        locale="en-US"
        lastPaidDay={validUntil}
        orderId={orderId}
      />,
      <UnlimitedRenewalFailureEmail
        amount={amount}
        checkoutUrl="https://workspace.deskohub.cz/en-US/passes/unlimited"
        key="failure"
        locale="en-US"
        orderId={orderId}
        outcome="payment-failed"
        renewalOn={validUntil}
      />,
    ];

    for (const template of templates) {
      const html = await render(template);
      expect(html).toContain(
        `href="mailto:${workspaceSiteConstants.contact.infoEmail}"`
      );
    }
  });
});

describe("reservation restoration email", () => {
  const englishSubject = reservationRestorationEmailSubject({
    locale: "en-US",
  });

  test.each(locales)(
    "renders in %s with the booking details and the access link",
    async (locale) => {
      const props = { ...createReservationRestorationPreviewProps(), locale };
      const [html, text] = await Promise.all([
        render(<ReservationRestorationEmail {...props} />),
        render(<ReservationRestorationEmail {...props} />, { plainText: true }),
      ]);

      expect(html).toContain(`lang="${locale}"`);
      const subject = reservationRestorationEmailSubject(props);
      expect(subject).not.toBe("");
      // Every catalog carries its own subject instead of the base fallback.
      if (locale !== "en-US") expect(subject).not.toBe(englishSubject);
      for (const { value } of reservationEmailDetails(
        props.reservation,
        locale
      )) {
        expect(text).toContain(value);
      }
      expect(html).toContain(`href="${props.accessUrl}"`);
    }
  );

  test("shows the reservation ID even when no access link was issued", async () => {
    const { locale, reservation } = createReservationRestorationPreviewProps();
    const html = await render(
      <ReservationRestorationEmail locale={locale} reservation={reservation} />
    );

    expect(html).toContain(reservation.id);
  });

  test("notes when the booker is responsible for letting in team table guests without emails", () => {
    const base = createCustomerReservationPreviewProps();
    const tableReservation = {
      ...base.reservation,
      seats: 4,
      reservationDetails: { kind: "table" as const },
    };

    const invitees = [
      testEmailAddress("table-one"),
      testEmailAddress("table-two"),
      testEmailAddress("table-three"),
    ];
    const withTwoUnemailed = reservationEmailDetails(
      tableReservation,
      "en-US",
      {
        contactName: "Ada",
        invitees: invitees.slice(0, 1),
      }
    );
    const seatsWithTwo = withTwoUnemailed.find((d) => d.label === "Seats");
    expect(seatsWithTwo?.note).toContain("2 guests");

    expect(
      withTwoUnemailed.some(
        (detail) => detail.note === "Everyone gets their own access email."
      )
    ).toBe(false);
    const bookerOnly = reservationEmailDetails(tableReservation, "en-US", {
      contactName: "Ada",
      invitees: [],
    });
    expect(
      bookerOnly.find((detail) => detail.label === "Seats")?.note
    ).toContain("3 guests");

    const withOneUnemailed = reservationEmailDetails(
      tableReservation,
      "en-US",
      {
        contactName: "Ada",
        invitees: invitees.slice(0, 2),
      }
    );
    const seatsWithOne = withOneUnemailed.find((d) => d.label === "Seats");
    expect(seatsWithOne?.note).toContain("1 guest ");

    const withAllEmailed = reservationEmailDetails(tableReservation, "en-US", {
      contactName: "Ada",
      invitees,
    });
    const seatsAllEmailed = withAllEmailed.find((d) => d.label === "Seats");
    expect(seatsAllEmailed?.note).toBeUndefined();
  });
});
