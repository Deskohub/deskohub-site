import Interpolate from "@doist/react-interpolate";
import Link from "next/link";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { Container } from "@/shared/components/container";
import { GlassPanel } from "@/shared/components/ui/glass-panel";
import { textLink } from "@/shared/components/ui/text-link";
import { getTeamFounders } from "../team-founders";
import { CensoredFounderName } from "./censored-founder-name";
import { FounderProfileImage } from "./founder-profile-image";

type TeamPageProps = {
  locale: Locale;
};

export function TeamPage({ locale }: TeamPageProps) {
  const founders = getTeamFounders(locale);

  return (
    <main className="relative overflow-hidden bg-navy-blue pb-20 pt-[calc(var(--site-header-height)+4rem)] text-white sm:pb-24 sm:pt-[calc(var(--site-header-height)+5rem)]">
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-radial-[circle_at_91%_81%] from-team-glow-mint to-transparent to-24%"
      />
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-radial-[circle_at_8%_18%] from-team-glow-amber to-transparent to-23%"
      />
      <div
        aria-hidden="true"
        className="absolute -right-24 top-20 size-72 rotate-12 rounded-team-ornament border-24 border-white/5"
      />

      <Container className="relative z-10">
        <div className="max-w-3xl">
          <h1 className="text-4xl leading-tight text-balance sm:text-5xl">
            {m.landingFoundersTitle({}, { locale })}
          </h1>
          <p className="mt-6 text-lg leading-8 text-white/82">
            {m.teamAboutLead({}, { locale })}
          </p>
          <p className="mt-4 text-lg leading-8 text-white/82">
            <Interpolate
              string={m.teamAboutBody({}, { locale })}
              mapping={{
                contact: (content) => (
                  <Link
                    href={`/${locale}/contact`}
                    className={textLink({ tone: "inverse" })}
                  >
                    {content}
                  </Link>
                ),
              }}
            />
          </p>
        </div>

        <div className="mt-10 grid max-w-4xl gap-8 xl:mt-12">
          {founders.map((founder) => (
            <article key={founder.role} className="relative overflow-visible">
              <div className="relative flex min-h-28 items-stretch sm:min-h-40">
                <div className="relative z-10 w-28 shrink-0 self-stretch sm:w-40">
                  <div className="absolute top-1/2 size-28 -translate-y-1/2 overflow-hidden rounded-full border-4 border-white bg-navy-blue shadow-founder-photo sm:size-40">
                    <FounderProfileImage
                      alt={
                        founder.name
                          ? m.teamFounderPhotoAlt(
                              { name: founder.name, role: founder.role },
                              { locale }
                            )
                          : m.teamUnnamedFounderPhotoAlt(
                              { role: founder.role },
                              { locale }
                            )
                      }
                      publicId={founder.imagePublicId}
                    />
                  </div>

                  <div className="absolute left-[calc(100%+1rem)] top-5 z-10 sm:top-6">
                    {founder.name ? (
                      <div className="w-fit rounded-full border border-burned-orange/30 bg-burned-orange px-3 py-1 text-xs font-medium uppercase tracking-[0.16em] text-white shadow-founder-badge">
                        {founder.name}
                      </div>
                    ) : (
                      <div className="w-max whitespace-nowrap rounded-full border border-burned-orange/30 bg-burned-orange px-3 py-1 leading-none shadow-founder-badge">
                        <CensoredFounderName className="text-xs tracking-[0.16em] drop-shadow-none" />
                      </div>
                    )}
                  </div>
                </div>

                <GlassPanel className="relative -ml-14 min-w-0 flex-1 sm:-ml-20">
                  <div className="px-5 pb-5 pl-18 pt-14 sm:px-6 sm:pb-6 sm:pl-24 sm:pt-16">
                    <h2 className="text-2xl leading-tight sm:text-3xl">
                      {founder.role}
                    </h2>
                    <p className="mt-2 text-sm leading-6 text-white/72 sm:mt-3 sm:leading-7">
                      {founder.description}
                    </p>
                  </div>
                </GlassPanel>
              </div>
            </article>
          ))}
        </div>
      </Container>
    </main>
  );
}
