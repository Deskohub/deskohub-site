import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type {
  EntryPackSize,
  PassTier,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getPassTierName } from "@deskohub/workspace-domain/features/passes/pass-offer.i18n";
import { withPassPurchaseCoffee } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { averageMonthlyRenewalPrice } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import {
  formatMoney,
  type Money,
  moneyWithValue,
} from "@deskohub/workspace-domain/shared/money/money";
import {
  formatInstantDateTime,
  formatPlainDate,
  formatPlainDateRange,
} from "@deskohub/workspace-domain/shared/utils/date-time-format";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { EmailButton } from "@deskohub/workspace-email-body/features/emails/components/email-button";
import { Link, Section, Text } from "react-email";
import type { DiscountQuote } from "../features/discounts/contracts";
import { EntryPackEmailCard } from "./_components/entry-pack-email-card";
import { WorkspaceEmailContactNote } from "./_components/workspace-email-contact-note";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
  WorkspaceEmailLabel,
  WorkspaceEmailNote,
} from "./_components/workspace-email-content";
import { WorkspaceEmailDetails } from "./_components/workspace-email-details";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";

export type EntryPackPurchaseEmailProps = {
  readonly orderId: OrderId;
  readonly tier: PassTier;
  readonly entryCount: EntryPackSize | null;
  readonly validFrom: PlainDate;
  readonly validUntil: PlainDate;
  readonly paidAt: Temporal.Instant;
  readonly quote: DiscountQuote;
  readonly holderEmail: string | null;
  readonly gift?: boolean;
  readonly invitationSent?: boolean;
  readonly invoiceRequested: boolean;
  readonly earlyStartRequested: boolean;
  readonly locale: Locale;
  readonly statusUrl: string;
  readonly accessUrl?: string;
  /** The desk an automatic renewal booked for the whole period. */
  readonly renewedDeskName?: string | null;
  readonly coffeeAmountMinor?: number;
  readonly renewal?: Money & {
    readonly acceptedAt: Temporal.Instant;
    readonly nextRenewalOn: PlainDate;
    readonly manageUrl: string;
  };
  readonly termsUrl: string;
};

export const entryPackPurchaseEmailSubject = ({
  locale,
  entryCount,
}: Pick<EntryPackPurchaseEmailProps, "locale"> &
  Partial<Pick<EntryPackPurchaseEmailProps, "entryCount">>) =>
  entryCount === null
    ? m.unlimitedPassStatusPaidTitle({}, { locale })
    : m.passEmailSubject({}, { locale });

const getPurchaseEmailBody = (
  props: Pick<EntryPackPurchaseEmailProps, "gift" | "holderEmail" | "locale">,
  unlimited: boolean,
  invited: string | false | null | undefined
) => {
  const options = { locale: props.locale };
  if (invited) {
    return (
      unlimited
        ? m.unlimitedPassGiftMailBuyerInvited
        : m.passGiftMailBuyerInvited
    )({ email: invited }, options);
  }
  if (unlimited) return m.unlimitedPassEmailBody({}, options);
  return props.gift || props.holderEmail
    ? m.passEmailGiftBody({}, options)
    : m.passEmailSelfBody({}, options);
};

const getPurchaseEmailOpenLabel = (unlimited: boolean, locale: Locale) =>
  unlimited
    ? m.unlimitedPassEmailOpen({}, { locale })
    : m.passEmailOpen({}, { locale });

const getPurchaseEmailEarlyStartNotice = ({
  unlimited,
  earlyStartRequested,
  locale,
}: {
  readonly unlimited: boolean;
  readonly earlyStartRequested: boolean;
  readonly locale: Locale;
}) => {
  if (!earlyStartRequested) return undefined;
  return unlimited
    ? m.unlimitedPassEmailEarlyStart({}, { locale })
    : m.passEmailEarlyStart({}, { locale });
};

const getPurchaseEmailPriceDetails = (
  props: Pick<
    EntryPackPurchaseEmailProps,
    "locale" | "quote" | "coffeeAmountMinor"
  >,
  product: string
) => {
  const { locale, quote, coffeeAmountMinor } = props;
  const options = { locale };
  const money = (amount: DiscountQuote["discountedSubtotal"]) =>
    formatMoney(amount, locale);
  const total = withPassPurchaseCoffee(
    quote.discountedSubtotal,
    coffeeAmountMinor
  );
  return [
    { label: product, value: money(quote.discountableSubtotal) },
    ...quote.discounts.map(({ discount, amount }) => ({
      label: discount.label,
      value: `−${money(amount)}`,
    })),
    ...(coffeeAmountMinor !== undefined
      ? [
          {
            label: m.checkoutSummaryItemCoffee({}, options),
            value: money(
              moneyWithValue(coffeeAmountMinor, quote.discountedSubtotal)
            ),
          },
        ]
      : []),
    {
      label:
        total.value === 0
          ? m.checkoutSummarySectionTotal({}, options)
          : m.passEmailPaidByCard({}, options),
      value: money(total),
    },
  ];
};

const getPurchaseEmailOrderDetails = ({
  locale,
  orderId,
  holderEmail,
  renewedDeskName,
  paidAt,
}: Pick<
  EntryPackPurchaseEmailProps,
  "locale" | "orderId" | "holderEmail" | "renewedDeskName" | "paidAt"
>) => {
  const options = { locale };
  return [
    { label: m.checkoutSummarySectionOrder({}, options), value: orderId },
    ...(holderEmail
      ? [{ label: m.passEmailFor({}, options), value: holderEmail }]
      : []),
    ...(renewedDeskName
      ? [
          {
            label: m.unlimitedAccessDesk({}, options),
            value: renewedDeskName,
          },
        ]
      : []),
    {
      label: m.passEmailPaidOn({}, options),
      value: formatInstantDateTime({
        instant: paidAt,
        locale,
        timeZone: workspaceSiteConstants.location.timeZone,
      }),
    },
  ];
};

export function EntryPackPurchaseEmail(props: EntryPackPurchaseEmailProps) {
  const { locale, holderEmail } = props;
  const options = { locale };
  const title = entryPackPurchaseEmailSubject(props);
  const unlimited = props.entryCount === null;
  const product = unlimited
    ? m.passUnlimited({}, options)
    : m.passEntryPack({}, options);
  const count =
    props.entryCount === null
      ? null
      : m.passEntryCount({ count: props.entryCount }, options);
  const invited = props.invitationSent && holderEmail;
  const earlyStartNotice = getPurchaseEmailEarlyStartNotice({
    unlimited,
    earlyStartRequested: props.earlyStartRequested,
    locale,
  });
  const dates = formatPlainDateRange({
    start: Temporal.PlainDate.from(props.validFrom),
    end: Temporal.PlainDate.from(props.validUntil).subtract({ days: 1 }),
    locale,
  });

  return (
    <WorkspaceEmailLayout locale={locale} preview={title}>
      <WorkspaceEmailHeading>{title}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>
        {getPurchaseEmailBody(props, unlimited, invited)}
      </WorkspaceEmailBody>

      {invited ? (
        <EntryPackEmailCard
          action={{
            label: (unlimited
              ? m.unlimitedPassEmailOpen
              : m.passGiftMailBuyerOpen)({}, options),
            url: props.statusUrl,
          }}
          dates={m.passEmailValid({ dates }, options)}
          entryCount={props.entryCount}
          locale={locale}
          tier={props.tier}
        />
      ) : (
        <Section className="mt-6 overflow-hidden rounded-[22px] border border-[#d8d9e4]">
          <Section bgcolor="#00024f" className="bg-navy px-4 py-6 text-center">
            <EmailButton href={props.statusUrl}>
              {getPurchaseEmailOpenLabel(unlimited, locale)}
            </EmailButton>
          </Section>
          <Section className="border-t-4 border-aquamarine bg-[#e9fff6] px-5 py-5 text-center">
            <WorkspaceEmailLabel>
              {product} · {getPassTierName(props.tier, locale)}
            </WorkspaceEmailLabel>
            {count && (
              <Text className="m-0 mt-1 text-[30px] font-bold leading-[38px] text-navy sm:text-[38px] sm:leading-[46px]">
                {count}
              </Text>
            )}
            <Text className="m-0 mt-1 text-[14px] text-navy">
              {m.passEmailValid({ dates }, options)}
            </Text>
          </Section>
        </Section>
      )}
      {props.renewal && (
        <WorkspaceEmailNote>
          {m.unlimitedRenewalAuthorized(
            {
              acceptedAt: formatInstantDateTime({
                instant: props.renewal.acceptedAt,
                locale,
                timeZone: workspaceSiteConstants.location.timeZone,
              }),
            },
            options
          )}{" "}
          {m.accountUnlimitedAutoRenewalPlan(
            {
              date: formatPlainDate({
                date: Temporal.PlainDate.from(props.renewal.nextRenewalOn),
                locale,
              }),
              amount: formatMoney(props.renewal, locale),
            },
            options
          )}{" "}
          {m.unlimitedRenewalMonthlyComparison(
            {
              amount: formatMoney(
                averageMonthlyRenewalPrice(props.renewal),
                locale
              ),
            },
            options
          )}{" "}
          <Link className="text-navy underline" href={props.renewal.manageUrl}>
            {m.unlimitedAutoRenewalReminderManageLink({}, options)}
          </Link>
        </WorkspaceEmailNote>
      )}
      {props.accessUrl && (
        <WorkspaceEmailNote>
          <Link className="text-navy underline" href={props.accessUrl}>
            {m.unlimitedPassOpenAccess({}, options)}
          </Link>
        </WorkspaceEmailNote>
      )}

      <WorkspaceEmailDetails
        details={getPurchaseEmailPriceDetails(props, product)}
      />

      <WorkspaceEmailDetails details={getPurchaseEmailOrderDetails(props)} />

      <Section className="mt-6 rounded-2xl bg-cream px-5 py-4">
        <Text className="m-0 text-[14px] leading-[23px] text-navy">
          {earlyStartNotice && `${earlyStartNotice} `}
          <Link className="text-navy underline" href={props.termsUrl}>
            {m.passEmailRefundTerms({}, options)}
          </Link>
        </Text>
      </Section>

      {props.invoiceRequested && (
        <WorkspaceEmailNote>
          {m.passEmailInvoice({}, options)}
        </WorkspaceEmailNote>
      )}
      <WorkspaceEmailContactNote locale={locale} />
    </WorkspaceEmailLayout>
  );
}
