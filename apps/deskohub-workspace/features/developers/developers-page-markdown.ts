import { Effect } from "effect";
import { getWorkspacePageUrl, type Locale } from "@/features/i18n";
import {
  type MarkdownBlocks,
  markdownHeading,
  markdownInlineCode,
  markdownLink,
  markdownParagraph,
} from "@/shared/markdown/markdown";
import { getDevelopersGuide } from "./developers-guide";

export const developersPageMarkdown = (
  locale: Locale
): Effect.Effect<MarkdownBlocks> => {
  const { title, lead, sections } = getDevelopersGuide(locale);

  return Effect.succeed([
    markdownHeading(1, title),
    markdownParagraph(lead),
    ...sections.flatMap(({ heading, blocks }) => [
      markdownHeading(2, heading),
      ...blocks.map((block) => {
        switch (block.kind) {
          case "mcp-url":
            return markdownParagraph(markdownLink(block.text, block.text));
          case "link":
            return markdownParagraph(
              markdownLink(getWorkspacePageUrl(block.path), block.text)
            );
          case "code":
            return markdownParagraph(markdownInlineCode(block.text));
          default:
            return markdownParagraph(block.text);
        }
      }),
    ]),
  ]);
};
