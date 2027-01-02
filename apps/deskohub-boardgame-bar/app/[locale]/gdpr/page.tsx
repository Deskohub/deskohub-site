import { Effect } from "effect";
import type { Metadata, ResolvingMetadata } from "next";
import type { RouteProps_locale } from "@/app/[locale]/route";
import GDPRText from "@/features/gdpr";
import { m } from "@/features/i18n";
import { LocalizedNextComponent } from "@/features/localization/localized-next-component";
import { metadata } from "@/shared/utils/metadata";

export async function generateMetadata(
  props: RouteProps_locale,
  parent: ResolvingMetadata
): Promise<Metadata> {
  const { locale } = await props.params;
  return metadata({
    title: () => m["gdpr.pageTitle"]({}, { locale }),
    description: () => m["gdpr.pageDescription"]({}, { locale }),
  })(props, parent);
}

export default LocalizedNextComponent.build(
  Effect.fn("GDPRPage")(function* () {
    return (
      <div className="min-h-[calc(100dvh-var(--header-height))] bg-gray-900 px-6 py-16">
        <article className="prose prose-sm prose-invert mx-auto">
          <h1>{m["gdpr.pageTitle"]()}</h1>
          {yield* GDPRText}
        </article>
      </div>
    );
  })
);
