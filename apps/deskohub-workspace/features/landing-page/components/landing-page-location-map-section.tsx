import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { Container } from "@/shared/components/container";
import { Button } from "@/shared/components/ui/button";
import { GlassCard } from "@/shared/components/ui/glass-card";
import {
  cn,
  type VariableStyle,
  workspaceFormattedAddress,
  workspaceGoogleDirectionsUrl,
} from "@/shared/utils";
import waveMask from "../images/wave-mask.svg";
import { LandingPageBackgroundNoise } from "./landing-page-background-noise";
import { LandingPageLocationMap } from "./landing-page-location-map";

type LandingPageLocationMapSectionProps = {
  locale: Locale;
  locationMapSectionId: string;
};

export function LandingPageLocationMapSection({
  locale,
  locationMapSectionId,
}: LandingPageLocationMapSectionProps) {
  const vars: VariableStyle<"separator-height"> = {
    "--separator-height": "120px",
  };
  return (
    <section
      id={locationMapSectionId}
      style={vars}
      className={cn(
        "@container relative overflow-hidden bg-page-warm text-navy-blue"
      )}
    >
      <div
        className="pointer-events-none absolute bg-location-separator mask-luminance mask-bottom mask-no-repeat mask-size-[100%_100%] top-0 left-0 right-0 h-(--separator-height) z-10"
        style={{
          maskImage: `url(${waveMask.src})`,
          WebkitMaskImage: `url(${waveMask.src})`,
        }}
      >
        <LandingPageBackgroundNoise className="bg-top" />
      </div>
      <div className="relative min-h-184 lg:min-h-136 pt-(--separator-height)">
        <LandingPageLocationMap
          activateLabel={m.landingLocationMapActivate({}, { locale })}
          label={m.landingLocationMapAlt({}, { locale })}
        />
        <div className="pointer-events-none absolute inset-0 bg-location-scrim lg:bg-location-scrim-wide" />

        <Container className="pointer-events-none relative z-10 flex min-h-184 items-start pt-8 pb-72 @max-[18rem]:px-2 lg:min-h-136 lg:items-end lg:py-10">
          <div className="pointer-events-auto w-full max-w-xl overflow-hidden rounded-4xl border border-white/45 shadow-panel-sm">
            {/* The radius sits inside the 1px border of the 2rem frame. */}
            <GlassCard optics={{ frost: 2 }} radius={31}>
              <div className="p-6 @max-[18rem]:p-3 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word sm:p-8">
                <h2 className="text-4xl leading-tight text-balance @max-[18rem]:text-2xl sm:text-5xl">
                  {m.landingLocationMapTitle({}, { locale })}
                </h2>
                <address className="mt-6 not-italic text-lg font-semibold leading-7">
                  {workspaceFormattedAddress}
                </address>
                <p className="mt-3 leading-7 text-navy-blue/80">
                  {m.landingLocationTransport({}, { locale })}
                </p>
                <h3 className="mt-7 text-2xl leading-tight">
                  {m.landingAccessTitle({}, { locale })}
                </h3>
                <ol className="mt-4 space-y-3 leading-6 text-navy-blue/80">
                  {[
                    m.landingAccessStepBook({}, { locale }),
                    m.landingAccessStepEmail({}, { locale }),
                    m.landingAccessStepKeypad({}, { locale }),
                    m.landingAccessStepStay({}, { locale }),
                  ].map((step, index) => (
                    <li
                      key={step}
                      className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-2 @max-[18rem]:grid-cols-[1.25rem_minmax(0,1fr)]"
                    >
                      <span
                        aria-hidden="true"
                        className="grid size-7 place-items-center rounded-full bg-navy-blue text-sm font-semibold text-white @max-[18rem]:size-5 @max-[18rem]:text-xs"
                      >
                        {index + 1}
                      </span>
                      <span className="min-w-0 pt-0.5">{step}</span>
                    </li>
                  ))}
                </ol>
                <Button asChild size="lg" caps wrap className="mt-7">
                  <a
                    href={workspaceGoogleDirectionsUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    {m.landingLocationMapCta({}, { locale })}
                  </a>
                </Button>
              </div>
            </GlassCard>
          </div>
        </Container>
      </div>
    </section>
  );
}
