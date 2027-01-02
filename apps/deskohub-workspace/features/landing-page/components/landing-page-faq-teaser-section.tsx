import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { getFaqAnswerId, getFaqQuestions } from "@/features/faq";
import { type Locale, m } from "@/features/i18n";
import { Container } from "@/shared/components/container";
import { Button } from "@/shared/components/ui/button";

/** The FAQ page's questions, answered on the FAQ page itself. */
export function LandingPageFaqTeaserSection({ locale }: { locale: Locale }) {
  return (
    <section
      aria-labelledby="landing-faq-teaser-heading"
      className="@container bg-page-warm text-navy-blue"
    >
      <Container className="grid grid-cols-1 gap-10 py-20 sm:py-28 lg:grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)] lg:gap-20">
        <div className="min-w-0 @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word">
          <h2
            id="landing-faq-teaser-heading"
            className="text-4xl leading-tight text-balance @max-[18rem]:text-2xl sm:text-5xl"
          >
            {m.landingFaqTeaserTitle({}, { locale })}
          </h2>
          <Button asChild size="lg" caps wrap className="mt-8">
            <Link href={`/${locale}/faq`}>
              {m.landingFaqTeaserLink({}, { locale })}
            </Link>
          </Button>
        </div>
        <ul className="min-w-0 border-t border-navy-blue/18 text-xl leading-snug @max-[18rem]:hyphens-auto @max-[18rem]:wrap-break-word sm:text-2xl">
          {getFaqQuestions(locale).map(({ value, question }) => (
            <li key={value} className="border-b border-navy-blue/18">
              {/* A full page load, because only the browser's own navigation
                  opens the answer, and it works without scripts. */}
              <a
                className="group flex items-center justify-between gap-4 py-5 underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-burned-orange"
                href={`/${locale}/faq#${getFaqAnswerId(value)}`}
              >
                <span className="min-w-0">{question}</span>
                <ChevronRight
                  aria-hidden="true"
                  className="size-5 shrink-0 text-burned-orange transition-transform group-hover:translate-x-0.5"
                />
              </a>
            </li>
          ))}
        </ul>
      </Container>
    </section>
  );
}
