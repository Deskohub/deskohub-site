import { Effect } from "effect";
import GDPRText from "@/features/gdpr";
import { m } from "@/features/i18n";
import { LocalizedNextComponent } from "@/features/localization/localized-next-component";
import { metadata } from "@/shared/utils/metadata";

export const generateMetadata = metadata({
  title: (locale) => m["gdpr.pageTitle"]({}, { locale }),
  description: (locale) => m["gdpr.pageDescription"]({}, { locale }),
});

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
