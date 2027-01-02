import Link from "next/link";
import { McpEndpoint } from "@/features/ai-assistants/components/mcp-endpoint";
import { getLocalizedPagePath, type Locale, m } from "@/features/i18n";
import { DocumentPage } from "@/shared/components/document-page";
import { getDevelopersGuide } from "../developers-guide";

export function DevelopersPage({ locale }: { locale: Locale }) {
  const { title, lead, sections } = getDevelopersGuide(locale);

  return (
    <DocumentPage
      eyebrow={m.footerDevelopersLink({}, { locale })}
      title={title}
      lead={lead}
    >
      {sections.map(({ id, heading, blocks }) => (
        <section
          aria-labelledby={`${id}-heading`}
          className="scroll-mt-[calc(var(--site-header-height)+1.5rem)] space-y-3"
          id={id}
          key={id}
        >
          <h2 className="text-2xl leading-tight" id={`${id}-heading`}>
            {heading}
          </h2>
          <div className="space-y-3 break-words text-base leading-7 text-navy-blue/78">
            {blocks.map((block) => {
              switch (block.kind) {
                case "code":
                  return (
                    <p key={block.text}>
                      <code className="inline-block max-w-full select-all break-all rounded-lg border border-navy-blue/10 bg-navy-blue/4 px-3 py-1.5 text-sm text-navy-blue">
                        {block.text}
                      </code>
                    </p>
                  );
                case "mcp-url":
                  return (
                    <McpEndpoint
                      key={block.text}
                      locale={locale}
                      url={block.text}
                    />
                  );
                case "link":
                  return (
                    <p key={block.path}>
                      <Link
                        className="font-medium text-navy-blue underline decoration-burned-orange/60 underline-offset-4 transition-colors hover:text-burned-orange"
                        href={getLocalizedPagePath(
                          locale,
                          `/[locale]${block.path}`
                        )}
                        prefetch={false}
                      >
                        {block.text}
                      </Link>
                    </p>
                  );
                default:
                  return <p key={block.text}>{block.text}</p>;
              }
            })}
          </div>
        </section>
      ))}
    </DocumentPage>
  );
}
