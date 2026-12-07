import Link from "next/link";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { Container } from "@/shared/components/container";
import { Button } from "@/shared/components/ui/button";
import { workspaceSiteConstants } from "@/shared/utils";

type LandingPageContactSectionProps = {
  locale: Locale;
  contactHref: string;
  deskohubBarCtaHref: string;
};

export function LandingPageContactSection({
  locale,
  contactHref,
  deskohubBarCtaHref,
}: LandingPageContactSectionProps) {
  const contactEmail = workspaceSiteConstants.contact.infoEmail;

  return (
    <section className="bg-[linear-gradient(180deg,#05083f_0%,#0d1258_45%,#15123e_100%)] pb-20 pt-20 sm:pb-24 sm:pt-24">
      <Container className="max-w-3xl">
        <div className="rounded-4xl border border-white/10 bg-navy-blue text-white shadow-panel-sm">
          <div className="space-y-1.5 p-6 pb-4">
            <div className="inline-flex items-center rounded-full border border-white/12 bg-white/8 px-2.5 py-1 font-semibold text-white text-xs uppercase tracking-[0.08em]">
              {m.landingNavContactLabel({}, { locale })}
            </div>
            <h2 className="text-4xl text-white leading-tight sm:text-5xl">
              {m.landingFooterContactTitle({}, { locale })}
            </h2>
            <p className="text-base text-white/74 leading-8">
              {m.landingFooterContactLead({}, { locale })}
            </p>
          </div>
          <div className="space-y-5 p-6 pt-0">
            <div className="rounded-3xl border border-white/10 bg-white/6 p-5 text-sm leading-7 text-white/78">
              <p>
                <a
                  href={`mailto:${contactEmail}`}
                  className="text-sunset-yellow transition-colors hover:text-white"
                >
                  {contactEmail}
                </a>
              </p>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row">
              <Button asChild size="lg" caps>
                <Link href={contactHref}>
                  {m.landingFooterContactCta({}, { locale })}
                </Link>
              </Button>
              <Button asChild variant="secondary" tone="inverse" size="lg" caps>
                <a href={deskohubBarCtaHref}>
                  {m.landingFooterBarCta({}, { locale })}
                </a>
              </Button>
            </div>
          </div>
        </div>
      </Container>
    </section>
  );
}
