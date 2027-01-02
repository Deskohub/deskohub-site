import Interpolate from "@doist/react-interpolate";
import Link from "next/link";
import type { ReactNode } from "react";

const className =
  "font-medium text-navy-blue underline decoration-burned-orange/60 underline-offset-4 transition-colors hover:text-burned-orange";

const renderLink = (href: string, content: ReactNode) => {
  if (href.startsWith("mailto:")) {
    return (
      <a href={href} className={className}>
        {content}
      </a>
    );
  }
  if (href.startsWith("https:")) {
    return (
      <a href={href} className={className} rel="noopener" target="_blank">
        {content}
      </a>
    );
  }
  return (
    <Link href={href} prefetch={false} className={className}>
      {content}
    </Link>
  );
};

/** Guide text whose `<name>…</name>` tags link to the matching `links` target. */
export function GuideText({
  text,
  links,
}: {
  readonly text: string;
  readonly links: Readonly<Record<string, string>>;
}) {
  return (
    <Interpolate
      string={text}
      mapping={Object.fromEntries(
        Object.entries(links).map(([name, href]) => [
          name,
          (content: ReactNode) => renderLink(href, content),
        ])
      )}
    />
  );
}
