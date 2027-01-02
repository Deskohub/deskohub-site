import Interpolate from "@doist/react-interpolate";
import { ArrowRight, DollarSign, Percent } from "lucide-react";
import type { DiscountAdjustment } from "@/features/discounts/contracts";
import type { LandingPageSaleBannerClick } from "../landing-page-sale-banner-analytics";
import { LandingPageSaleBannerLink } from "./landing-page-sale-banner-link";

/**
 * Keeps the translated template separate from the admin-entered title so the
 * title always renders as literal text instead of interpolation markup.
 */
export type LandingPageSaleBannerLabel = {
  template: string;
  title: string;
  adjustment: string;
};

export type LandingPageSaleBannerContent = {
  label: LandingPageSaleBannerLabel;
  adjustmentKind: DiscountAdjustment["kind"];
  statusLabel: string;
  ctaLabel: string;
  href: string;
  click: LandingPageSaleBannerClick;
};

export function LandingPageSaleBanner({
  content,
}: {
  content: LandingPageSaleBannerContent;
}) {
  // The wide layout starts where the banner has 38rem, the sm breakpoint at
  // normal text size, so enlarged text keeps the layout it has room for.
  const ticketMask =
    "radial-gradient(circle 0.75rem at left center, transparent calc(100% - 1px), #000), radial-gradient(circle 0.75rem at right center, transparent calc(100% - 1px), #000)";

  return (
    <aside
      aria-label={content.statusLabel}
      className="@container relative z-20 mx-auto mt-6 w-[calc(100%-2rem)] max-w-4xl text-left text-navy-blue drop-shadow-banner"
    >
      <div
        className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-3xl bg-page-warm mask-no-repeat mask-position-[left_center,right_center] mask-size-[51%_100%] px-7 py-3 @max-[18rem]:grid-cols-[auto_minmax(0,1fr)] @max-[18rem]:gap-y-2 @max-[18rem]:px-4 @min-[38rem]:px-9"
        style={{ maskImage: ticketMask, WebkitMaskImage: ticketMask }}
      >
        {
          {
            fixed: (
              <DollarSign
                aria-hidden="true"
                className="size-9 shrink-0 text-burned-orange @max-[18rem]:size-6 @min-[38rem]:size-10"
              />
            ),
            percentage: (
              <Percent
                aria-hidden="true"
                className="size-9 shrink-0 text-burned-orange @max-[18rem]:size-6 @min-[38rem]:size-10"
              />
            ),
          }[content.adjustmentKind]
        }
        <div className="min-w-0 wrap-break-word @max-[18rem]:order-first @max-[18rem]:col-span-full @max-[18rem]:hyphens-auto">
          <p className="text-sm font-semibold leading-6 @min-[38rem]:text-base">
            <Interpolate
              string={content.label.template}
              mapping={{
                title: content.label.title,
                adjustment: content.label.adjustment,
                discount: (value) => (
                  <span
                    className="whitespace-nowrap font-bold text-sunset-yellow-ink @max-[18rem]:whitespace-normal"
                    data-landing-sale-discount-value
                  >
                    {value}
                  </span>
                ),
              }}
            />
          </p>
          <p className="text-site-caption font-semibold uppercase tracking-[0.16em] text-burned-orange">
            {content.statusLabel}
          </p>
        </div>
        <div className="min-w-0 justify-self-end">
          <LandingPageSaleBannerLink
            click={content.click}
            href={content.href}
            label={content.ctaLabel}
          >
            <span className="hidden @min-[38rem]:inline">
              {content.ctaLabel}
            </span>
            <ArrowRight aria-hidden="true" className="size-4 shrink-0" />
          </LandingPageSaleBannerLink>
        </div>
      </div>
    </aside>
  );
}
