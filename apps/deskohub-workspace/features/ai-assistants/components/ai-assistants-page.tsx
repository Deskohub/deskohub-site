import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { DocumentPage } from "@/shared/components/document-page";
import {
  type AiAssistantsGuide,
  type AiAssistantsGuideBlock,
  getAiAssistantsGuide,
} from "../ai-assistants-guide";
import { GuideText } from "./guide-text";
import { McpEndpoint } from "./mcp-endpoint";

type GuideBlockProps = {
  block: AiAssistantsGuideBlock;
  links: AiAssistantsGuide["links"];
  locale: Locale;
};

function GuideBlock({ block, links, locale }: GuideBlockProps) {
  switch (block.kind) {
    case "paragraph":
      return (
        <p>
          <GuideText text={block.text} links={links} />
        </p>
      );
    case "steps":
      return (
        <ol className="list-decimal space-y-2 pl-6 marker:font-semibold marker:text-burned-orange">
          {block.items.map((item) => (
            <li key={item} className="pl-1">
              <GuideText text={item} links={links} />
            </li>
          ))}
        </ol>
      );
    case "list":
      return (
        <ul className="list-disc space-y-2 pl-6 marker:text-burned-orange">
          {block.items.map((item) => (
            <li key={item} className="pl-1">
              <GuideText text={item} links={links} />
            </li>
          ))}
        </ul>
      );
    case "url":
      return (
        <div className="wrap-anywhere">
          <McpEndpoint locale={locale} url={block.url} />
        </div>
      );
  }
}

type AiAssistantsPageProps = {
  locale: Locale;
};

/** How to use Deskohub Workspace from Claude, Grok, ChatGPT and other MCP clients. */
export function AiAssistantsPage({ locale }: AiAssistantsPageProps) {
  const guide = getAiAssistantsGuide(locale);

  return (
    <DocumentPage
      eyebrow={m.aiAssistantsPageEyebrow({}, { locale })}
      title={guide.title}
      lead={guide.lead}
    >
      {guide.sections.map((section) => (
        <section
          key={section.id}
          id={section.id}
          aria-labelledby={`${section.id}-heading`}
          className="scroll-mt-[calc(var(--site-header-height)+1.5rem)] space-y-3"
        >
          <h2 id={`${section.id}-heading`} className="text-2xl leading-tight">
            {section.heading}
          </h2>
          <div className="space-y-3 text-base leading-7 text-navy-blue/78">
            {section.blocks.map((block, index) => (
              <GuideBlock
                // biome-ignore lint/suspicious/noArrayIndexKey: A section's blocks are authored in a fixed order.
                key={`${section.id}-${index}`}
                block={block}
                links={guide.links}
                locale={locale}
              />
            ))}
          </div>
        </section>
      ))}
    </DocumentPage>
  );
}
