import type { ReactNode } from "react";
import { Container } from "@/shared/components/container";

type DocumentPageProps = {
  eyebrow: string;
  title: string;
  lead: string;
  /** A line under the lead, such as when the document last changed. */
  meta?: ReactNode;
  children: ReactNode;
};

/** A long-form public document on a card: legal texts and help guides. */
export function DocumentPage({
  eyebrow,
  title,
  lead,
  meta,
  children,
}: DocumentPageProps) {
  return (
    <main className="min-h-dvh overflow-x-clip bg-paper text-navy-blue">
      <section className="relative isolate overflow-hidden pb-20 pt-28 sm:pb-24 sm:pt-36">
        <div className="absolute inset-0 -z-10 bg-(image:--document-backdrop)" />

        <Container>
          <div className="mx-auto max-w-4xl wrap-break-word rounded-4xl border border-white/60 bg-white/92 p-8 shadow-document backdrop-blur-sm sm:p-12">
            <div className="space-y-5">
              <div className="inline-flex rounded-full border border-navy-blue/10 bg-navy-blue/4 px-4 py-2 text-caption uppercase tracking-[0.18em] text-burned-orange">
                {eyebrow}
              </div>
              <h1 className="text-balance text-4xl leading-none sm:text-5xl">
                {title}
              </h1>
              <p className="max-w-3xl text-base leading-7 text-navy-blue/72 sm:text-lg">
                {lead}
              </p>
              {meta}
            </div>

            <div className="mt-10 space-y-8">{children}</div>
          </div>
        </Container>
      </section>
    </main>
  );
}
