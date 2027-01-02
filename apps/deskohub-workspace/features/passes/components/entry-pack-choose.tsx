import { ChevronDown } from "lucide-react";
import Image from "next/image";
import { useId } from "react";
import openSpaceArtwork from "@/features/cowork/assets/open-space.png";
import reservedDeskArtwork from "@/features/cowork/assets/reserved-desk.png";
import workstationArtwork from "@/features/cowork/assets/reserved-desk-workstation.png";
import { type Locale, m } from "@/features/i18n";
import { ReservationFormCard } from "@/features/reservation/components/reservation-form-card";
import { PageForm } from "@/shared/components/page-form";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import { cn } from "@/shared/utils";
import {
  type EntryPackProduct,
  type EntryPackSize,
  entryPackOffers,
  getEntryPackPrice,
  type PassTier,
  passTiers,
} from "../pass-offer";
import { formatPassDate, getEntryPackCoffeeCopy } from "../pass-offer.i18n";
import { EntryPackBookingNotice } from "./entry-pack-booking-notice";
import { PassCheckoutContinue } from "./pass-checkout-continue";

const artwork = {
  "open-space": openSpaceArtwork,
  "reserved-desk": reservedDeskArtwork,
  "reserved-desk-workstation": workstationArtwork,
};

const getEntryPackSeatName = (tier: PassTier, locale: Locale) =>
  ({
    "open-space": m.passTierOpenSpace({}, { locale }),
    "reserved-desk": m.entryPackCheckoutReservedDesk({}, { locale }),
    "reserved-desk-workstation": m.entryPackCheckoutWorkstation({}, { locale }),
  })[tier];

function SelectionRadioDot({ selected }: { readonly selected: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full border-2 transition",
        selected
          ? "border-burned-orange bg-burned-orange"
          : "border-navy-blue/25 bg-white"
      )}
    >
      {selected && <span className="size-2 rounded-full bg-white" />}
    </span>
  );
}

function EntryPackSizeFieldset({
  locale,
  product,
  onChange,
}: {
  readonly locale: Locale;
  readonly product: EntryPackProduct;
  readonly onChange: (product: EntryPackProduct) => void;
}) {
  const legendId = useId();
  const offers = entryPackOffers.filter(
    (offer) => offer.product.tier === product.tier
  );

  return (
    <fieldset className="space-y-3">
      <legend
        id={legendId}
        className="font-semibold text-sm uppercase tracking-widest text-navy-blue/75"
      >
        {m.entryPackCheckoutSizeHeading({}, { locale })}
      </legend>
      <div
        role="radiogroup"
        aria-labelledby={legendId}
        className="grid gap-2 @min-[17rem]:grid-cols-2 @sm:gap-3"
      >
        {offers.map((offer) => {
          const count = offer.product.size;
          const isSelected = product.size === count;
          return (
            <label
              key={count}
              data-entry-pack-size={count}
              className={cn(
                "relative flex cursor-pointer flex-col gap-1 rounded-tile border p-2.5 @sm:p-4 transition duration-200 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-burned-orange",
                isSelected
                  ? "border-burned-orange bg-burned-orange/8 ring-2 ring-burned-orange/15"
                  : "border-navy-blue/15 bg-white hover:border-burned-orange/45"
              )}
            >
              <input
                type="radio"
                name="entry-pack-size"
                value={String(count)}
                checked={isSelected}
                onChange={() => onChange({ ...product, size: count })}
                className="absolute inset-0 size-full cursor-pointer scroll-mt-[var(--site-header-height)] [@media(min-height:36rem)_and_(min-width:18rem)]:scroll-mb-[calc(14rem+var(--install-bar-space,0px))] opacity-0"
              />
              <span className="flex items-center justify-between gap-2">
                <span className="min-w-0 wrap-anywhere text-base font-semibold text-navy-blue @sm:text-lg">
                  {m.passEntryCount({ count }, { locale })}
                </span>
                <SelectionRadioDot selected={isSelected} />
              </span>
              <span className="text-sm text-navy-blue/75">
                {m.entryPackCheckoutValidityMonths(
                  { months: offer.validityMonths },
                  { locale }
                )}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function EntryPackSeatFieldset({
  locale,
  product,
  onChange,
}: {
  readonly locale: Locale;
  readonly product: EntryPackProduct;
  readonly onChange: (product: EntryPackProduct) => void;
}) {
  const legendId = useId();

  return (
    <fieldset className="space-y-3">
      <legend
        id={legendId}
        className="font-semibold text-sm uppercase tracking-widest text-navy-blue/75"
      >
        {m.entryPackCheckoutSeatHeading({}, { locale })}
      </legend>
      <div role="radiogroup" aria-labelledby={legendId} className="grid gap-3">
        {passTiers.map((option) => {
          const isSelected = product.tier === option;
          const packPrice = getEntryPackPrice({
            kind: "entry-pack",
            tier: option,
            size: product.size,
          });
          const dayPrice = currencyCZK(
            Math.round(packPrice.value / product.size)
          );
          const summary = {
            "open-space": m.entryPackCheckoutOpenSpaceSummary({}, { locale }),
            "reserved-desk": m.entryPackCheckoutReservedDeskSummary(
              {},
              { locale }
            ),
            "reserved-desk-workstation": m.entryPackCheckoutWorkstationSummary(
              {},
              { locale }
            ),
          }[option];

          return (
            <label
              key={option}
              data-entry-pack-tier={option}
              className={cn(
                "relative flex cursor-pointer items-center gap-3 rounded-tile border py-3 ps-2 pe-4 transition duration-200 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-burned-orange sm:gap-4 sm:py-3.5 sm:ps-3 sm:pe-5",
                isSelected
                  ? "border-burned-orange bg-burned-orange/8 ring-2 ring-burned-orange/15"
                  : "border-navy-blue/15 bg-white hover:border-burned-orange/45"
              )}
            >
              <input
                type="radio"
                name="entry-pack-tier"
                value={option}
                checked={isSelected}
                onChange={() => onChange({ ...product, tier: option })}
                className="absolute inset-0 size-full cursor-pointer scroll-mt-[var(--site-header-height)] [@media(min-height:36rem)_and_(min-width:18rem)]:scroll-mb-[calc(14rem+var(--install-bar-space,0px))] opacity-0"
              />
              <span
                aria-hidden="true"
                className="hidden h-14 w-16 @min-[16rem]:block @min-[19rem]:h-18 @min-[19rem]:w-22 shrink-0 overflow-hidden rounded-xl sm:h-20 sm:w-26"
              >
                <Image
                  alt=""
                  src={artwork[option]}
                  className="size-full object-cover object-right mix-blend-multiply"
                />
              </span>
              <span className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                <span className="block text-base font-semibold text-navy-blue sm:text-lg">
                  {getEntryPackSeatName(option, locale)}
                </span>
                <span className="block text-sm text-navy-blue/75">
                  {summary}
                </span>
                <span className="block pt-0.5 text-sm font-semibold text-aquamarine-ink">
                  {m.entryPackCheckoutPerDay(
                    { price: formatMoney(dayPrice, locale) },
                    { locale }
                  )}
                </span>
                <span className="block text-sm text-navy-blue/75">
                  {getEntryPackCoffeeCopy(option, locale)}
                </span>
              </span>
              <SelectionRadioDot selected={isSelected} />
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function OpenSpaceRules({ locale }: { readonly locale: Locale }) {
  return (
    <details className="group rounded-2xl border border-navy-blue/12 bg-page-sand/70 px-4 py-3 text-sm text-navy-blue/80">
      <summary className="scroll-mt-[var(--site-header-height)] [@media(min-height:36rem)_and_(min-width:18rem)]:scroll-mb-[calc(14rem+var(--install-bar-space,0px))] flex cursor-pointer list-none items-center justify-between gap-3 rounded-sm font-semibold text-navy-blue focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-burned-orange">
        <span>{m.entryPackCheckoutOpenSpaceRulesToggle({}, { locale })}</span>
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 text-navy-blue/65 transition-transform duration-200 group-open:rotate-180"
        />
      </summary>
      <p className="mt-2 leading-6">
        {m.reservationOpenSpaceEtiquette({}, { locale })}
      </p>
    </details>
  );
}

function EntryPackSummary({
  locale,
  product,
  validUntil,
}: {
  readonly locale: Locale;
  readonly product: EntryPackProduct;
  readonly validUntil?: string;
}) {
  const offer = entryPackOffers.find(
    (candidate) =>
      candidate.product.tier === product.tier &&
      candidate.product.size === product.size
  );
  const expiryText = validUntil
    ? m.entryPackCheckoutValidUntilDate(
        { date: formatPassDate(validUntil, locale) },
        { locale }
      )
    : offer &&
      m.entryPackCheckoutValidityMonths(
        { months: offer.validityMonths },
        { locale }
      );

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <div className="min-w-0 space-y-0.5">
        <p className="font-semibold text-navy-blue">
          {m.entryPackCheckoutSummarySelection(
            {
              seat: getEntryPackSeatName(product.tier, locale),
              entries: m.passEntryCount({ count: product.size }, { locale }),
            },
            { locale }
          )}
        </p>
        {expiryText && (
          <p className="text-sm text-navy-blue/75">{expiryText}</p>
        )}
      </div>
      <output className="shrink-0 whitespace-nowrap font-heading text-xl font-bold text-navy-blue sm:text-2xl">
        {formatMoney(getEntryPackPrice(product), locale)}
      </output>
    </div>
  );
}

export function EntryPackChoose({
  locale,
  product,
  validity,
  onChange,
  onContinue,
}: {
  readonly locale: Locale;
  readonly product: EntryPackProduct;
  readonly validity: Partial<Record<EntryPackSize, string>>;
  readonly onChange: (product: EntryPackProduct) => void;
  readonly onContinue: () => void;
}) {
  return (
    <ReservationFormCard flushBottom>
      <PageForm
        className="@container space-y-6"
        earlyFields={["entry-pack-size", "entry-pack-tier"]}
        onEarlyEntries={(entries) => {
          const size = entries.get("entry-pack-size") ?? String(product.size);
          const tier = entries.get("entry-pack-tier") ?? product.tier;
          const offer = entryPackOffers.find(
            (candidate) =>
              String(candidate.product.size) === size &&
              candidate.product.tier === tier
          );
          if (offer) onChange(offer.product);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          onContinue();
        }}
      >
        <EntryPackSizeFieldset
          locale={locale}
          product={product}
          onChange={onChange}
        />
        <EntryPackBookingNotice locale={locale} />
        <EntryPackSeatFieldset
          locale={locale}
          product={product}
          onChange={onChange}
        />
        {product.tier === "open-space" && <OpenSpaceRules locale={locale} />}
        {/* Leave room for the header and a full seat above the summary.
            In a short or zoomed viewport the footer scrolls with the form. */}
        <footer className="[@media(min-height:36rem)_and_(min-width:18rem)]:sticky bottom-[var(--install-bar-space,0px)] z-10 -mx-6 space-y-4 border-t border-navy-blue/12 bg-white/95 px-6 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] backdrop-blur-sm">
          <EntryPackSummary
            locale={locale}
            product={product}
            validUntil={validity[product.size]}
          />
          <PassCheckoutContinue locale={locale} />
        </footer>
      </PageForm>
    </ReservationFormCard>
  );
}
