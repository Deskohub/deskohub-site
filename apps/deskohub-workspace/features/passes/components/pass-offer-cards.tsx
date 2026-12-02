import Interpolate from "@doist/react-interpolate";
import type { CSSProperties, ReactNode } from "react";
import workspaceMark from "@/assets/logo/small-bg:dark.svg";
import { type Locale, m } from "@/features/i18n";
import { cn, type VariableStyle } from "@/shared/utils";
import { entryPackOffers, type PassTier } from "../pass-offer";
import { formatPassDate, getPassTierName } from "../pass-offer.i18n";

type PassOfferCardProps = {
  /** The purchase page, carrying the customer's draft. */
  readonly href: string;
  readonly locale: Locale;
  readonly tier: PassTier;
};

const entryPackSizes = entryPackOffers.map(({ product }) => product.size);
const smallerEntryPack = Math.min(...entryPackSizes);
const largerEntryPack = Math.max(...entryPackSizes);

const markMask = `url("${workspaceMark.src}") center / contain no-repeat`;

/** Cuts the round notches of a ticket's tear-off seam. */
const notchMask = ({
  fold,
  top,
  bottom,
  radius,
}: Record<"fold" | "top" | "bottom" | "radius", string>) => {
  const notch = (at: string) =>
    `radial-gradient(circle at ${fold} ${at}, transparent calc(${radius} - .35px), black ${radius})`;
  const mask = `${notch(top)}, ${notch(bottom)}`;
  return {
    maskImage: mask,
    WebkitMaskImage: mask,
    maskComposite: "intersect",
    WebkitMaskComposite: "source-in",
  } satisfies CSSProperties;
};

/**
 * The Entry pack's Workspace watermark: one half of the mark on each side of
 * the seam, darkening the ticket body and softly lighting the stub.
 */
const watermarkHalf = {
  position: "absolute",
  insetInlineStart: "calc(var(--fold) - var(--seam-from-mark-start))",
  insetBlockEnd:
    "calc(-15px + .493 * (var(--old-mark-size) - var(--mark-size)))",
  inlineSize: "var(--mark-size)",
  aspectRatio: "1",
  mask: markMask,
  WebkitMask: markMask,
} satisfies CSSProperties;

/** The Entry pack ticket face: its seam, fold shading, and watermark sizes. */
const entryPackTicketFace: VariableStyle<
  "old-mark-size" | "mark-size" | "seam-from-mark-start" | "fold"
> = {
  "--old-mark-size": "clamp(85px, 37cqi, 152px)",
  "--mark-size": "calc((21px + .771 * var(--old-mark-size)) / .2725)",
  "--seam-from-mark-start":
    "calc(5px + .771 * var(--old-mark-size) + .229 * var(--mark-size))",
  "--fold": "calc(100% - max(82px, 27%) + 1px)",
  background:
    "linear-gradient(90deg, #a43810 0 4px, #fff5e9 4px var(--fold), #fae7d1 var(--fold) 100%)",
  ...notchMask({
    fold: "var(--fold)",
    top: "-1px",
    bottom: "calc(100% + 1px)",
    radius: "10px",
  }),
};

function PassOfferLink({
  "aria-describedby": describedBy,
  children,
  href,
  label,
}: {
  readonly "aria-describedby"?: string;
  readonly children: ReactNode;
  readonly href: string;
  readonly label: string;
}) {
  return (
    <a
      aria-describedby={describedBy}
      aria-label={label}
      className="group grid min-w-0 rounded-xl text-balance text-inherit no-underline focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-pass-focus"
      href={href}
    >
      {children}
    </a>
  );
}

function PassOfferAction({ children }: { readonly children: ReactNode }) {
  return (
    <span className="inline-flex w-fit items-center gap-2 text-pass-action leading-[1.25] font-[740] text-balance underline-offset-[.18em] group-hover:underline">
      {children}
      <span
        aria-hidden="true"
        className="size-1.5 flex-none rotate-45 border-t-[calc(var(--spacing)*0.375)] border-e-[calc(var(--spacing)*0.375)]"
      />
    </span>
  );
}

// The global h3 rule sets the subheading font outside any layer, so the
// title sets its font on a span inside the heading. The heading keeps the
// line-height class so the Hindi line-height rule in globals.css still matches.
const offerTitleClassName =
  "block font-heading text-(length:--text-pass-title) font-[690] tracking-[-0.05em] text-balance wrap-break-word";
const offerDetailClassName =
  "mt-1.75 text-(length:--text-pass-detail) leading-[1.36] text-balance";

/**
 * An Entry pack as a perforated admission ticket whose outline follows both
 * notches of its tear-off stub.
 */
export function EntryPackOfferCard({ href, locale, tier }: PassOfferCardProps) {
  return (
    <PassOfferLink
      href={href}
      label={m.entryPackOfferLabel(
        { tier: getPassTierName(tier, locale) },
        { locale }
      )}
    >
      <article
        className="@container relative isolate grid min-h-41 grid-cols-[minmax(0,1fr)_minmax(82px,27%)] border border-transparent text-pass-entry-ink"
        data-pass-offer="entry-pack"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-px -z-10 drop-shadow-pass-ticket"
        >
          <span
            className="absolute inset-0 rounded-pass-ticket-edge bg-pass-entry-edge"
            style={notchMask({
              fold: "calc(100% - max(82px, calc(27% - .54px)))",
              top: "0px",
              bottom: "100%",
              radius: "9px",
            })}
          />
          <span
            className="absolute inset-px isolate overflow-clip rounded-pass-ticket"
            style={entryPackTicketFace}
          >
            <span
              className="bg-pass-entry-watermark opacity-78 mix-blend-darken [clip-path:inset(0_calc(100%_-_var(--seam-from-mark-start))_0_0)]"
              data-watermark="body"
              style={watermarkHalf}
            />
            <span
              className="bg-pass-entry-watermark-stub opacity-72 mix-blend-soft-light [clip-path:inset(0_0_0_var(--seam-from-mark-start))]"
              data-watermark="stub"
              style={watermarkHalf}
            />
          </span>
        </span>
        <div className="grid content-between gap-3.5 px-4 py-3.5 @max-[320px]:ps-3.75 @max-[320px]:pe-2.5">
          <header>
            <h3 className="leading-[1.05]">
              <span
                className={cn(
                  offerTitleClassName,
                  "@max-[320px]:text-pass-title-compact"
                )}
              >
                {m.passEntryPack({}, { locale })}
              </span>
            </h3>
            <p className={cn(offerDetailClassName, "text-pass-entry-detail")}>
              {m.entryPackOfferTagline({}, { locale })}
            </p>
          </header>
          <PassOfferAction>
            {m.entryPackOfferAction({}, { locale })}
          </PassOfferAction>
        </div>
        <div className="relative grid min-w-0 content-center border-s-2 border-transparent px-2 py-4 text-center before:absolute before:inset-y-2.75 before:-start-0.5 before:border-s-2 before:border-dashed before:border-pass-entry-seam before:content-['']">
          <span className="text-pass-sizes leading-none font-[740] tracking-[-0.04em] text-balance @max-[255px]:text-pass-sizes-compact">
            {m.entryPackOfferSizes(
              { smaller: smallerEntryPack, larger: largerEntryPack },
              { locale }
            )}
          </span>
          <span className="mt-1 text-pass-caption font-[690] tracking-[.08em] uppercase">
            {m.entryPackOfferVisits({}, { locale })}
          </span>
        </div>
      </article>
    </PassOfferLink>
  );
}

const unlimitedPassColours: VariableStyle<
  "pass-base" | "pass-top" | "pass-glow" | "pass-line"
> = {
  "--pass-base": "#761730",
  "--pass-top": "#83223a",
  "--pass-glow": "#942941",
  "--pass-line": "#f5c0d050",
  background:
    "radial-gradient(ellipse at 100% 0%, var(--pass-glow) 0%, transparent 58%), linear-gradient(158deg, var(--pass-top) 5%, var(--pass-base) 84%)",
};

/**
 * An Unlimited pass as a Workspace membership credential: issuer line with a
 * foil stripe, the Workspace mark in the photo area, and the expiry a pass
 * bought for this draft would have.
 */
export function UnlimitedPassOfferCard({
  expiresOn,
  href,
  locale,
  tier,
  expiryId,
}: PassOfferCardProps & {
  readonly expiresOn: Temporal.PlainDate;
  /** Lets the link describe itself with the expiry. */
  readonly expiryId: string;
}) {
  return (
    <PassOfferLink
      aria-describedby={expiryId}
      href={href}
      label={m.unlimitedPassOfferLabel(
        { tier: getPassTierName(tier, locale) },
        { locale }
      )}
    >
      <article
        className="@container grid min-h-41 rounded-2xl border border-pass-unlimited-border text-pass-unlimited-ink shadow-pass-unlimited"
        data-pass-offer="unlimited"
        style={unlimitedPassColours}
      >
        <div className="relative grid grid-cols-[clamp(48px,20cqw,66px)_minmax(0,1fr)] content-between items-center gap-x-3 gap-y-2 px-3.5 py-3 @max-[380px]:grid-cols-[clamp(48px,20cqi,66px)_minmax(0,1fr)] @max-[380px]:gap-x-2.25 @max-[380px]:gap-y-1.75 @max-[380px]:px-3 @max-[380px]:py-2.5 @max-[255px]:grid-cols-[54px_minmax(0,1fr)]">
          <div className="col-span-full flex items-center gap-2 text-pass-fine leading-[1.2] font-semibold text-pass-unlimited-subtle @max-[320px]:text-pass-fine-compact">
            <span>{m.workspaceTitle({}, { locale })}</span>
            <span
              aria-hidden="true"
              className="h-px flex-1 bg-linear-to-r from-pass-unlimited-line to-transparent"
            />
            <span
              aria-hidden="true"
              className="h-1 w-8.75 flex-none rounded-xs bg-linear-105/srgb from-pass-foil-start via-pass-foil-mid via-55% to-pass-foil-end"
              data-foil-stripe=""
            />
          </div>
          <div
            aria-hidden="true"
            className="grid aspect-[1/1.02] place-items-center rounded-lg border border-pass-unlimited-photo-border p-2.75 @max-[380px]:p-1.75 [background:repeating-linear-gradient(138deg,var(--color-pass-unlimited-photo-stripe)_0_1px,transparent_1px_6px),linear-gradient(132deg,var(--color-pass-unlimited-photo-glow-start),var(--color-pass-unlimited-photo-glow-end)_77%)]"
          >
            <span
              className="aspect-[289/327] w-[min(100%,48px)] bg-pass-unlimited-mark"
              data-workspace-mark=""
              style={{ mask: markMask, WebkitMask: markMask }}
            />
          </div>
          <header>
            <h3 className="leading-[1.05]">
              <span
                className={cn(
                  offerTitleClassName,
                  "@max-[380px]:text-pass-title-medium @max-[320px]:text-pass-title-small"
                )}
              >
                {m.passMembership({}, { locale })}
              </span>
            </h3>
            <p
              className={cn(
                offerDetailClassName,
                "text-pass-unlimited-subtle @max-[380px]:mt-1 @max-[380px]:leading-[1.24] @max-[320px]:text-pass-action"
              )}
            >
              {
                {
                  "open-space": m.unlimitedPassOfferTaglineOpenSpace(
                    {},
                    { locale }
                  ),
                  "reserved-desk": m.unlimitedPassOfferTaglineReservedDesk(
                    {},
                    { locale }
                  ),
                  "reserved-desk-workstation":
                    m.unlimitedPassOfferTaglineReservedDesk({}, { locale }),
                }[tier]
              }
            </p>
          </header>
          <footer className="col-span-full flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-pass-unlimited-line pt-2 text-pass-unlimited-footer @max-[380px]:pt-1.75">
            <span
              className="flex-[1_1_0] text-pass-fine leading-[1.2] font-normal text-pass-unlimited-expiry @max-[320px]:text-pass-fine-compact text-balance"
              id={expiryId}
            >
              <Interpolate
                string={m.unlimitedPassOfferExpiry(
                  { date: formatPassDate(expiresOn.toString(), locale) },
                  { locale }
                )}
                mapping={{
                  date: (label) => (
                    <time
                      className="whitespace-nowrap"
                      dateTime={expiresOn.toString()}
                    >
                      {label}
                    </time>
                  ),
                }}
              />
            </span>
            <span className="ms-auto @max-[320px]:[&>span]:text-pass-caption">
              <PassOfferAction>
                {m.unlimitedPassOfferAction({}, { locale })}
              </PassOfferAction>
            </span>
          </footer>
        </div>
      </article>
    </PassOfferLink>
  );
}
