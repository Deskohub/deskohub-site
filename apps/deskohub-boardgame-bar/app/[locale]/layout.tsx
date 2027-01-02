import { Effect } from "effect";
import type { Metadata } from "next";
import { env } from "@/env";
import { getLocale, locales } from "@/features/i18n";
import { LocalizedNextComponent } from "@/features/localization/localized-next-component";
import { resolveMetadataBase } from "@/public-domain";
import RootLayout from "../rootLayout";

export const metadata: Metadata = {
  metadataBase: resolveMetadataBase({
    vercelEnv: env.NEXT_PUBLIC_VERCEL_ENV,
    vercelUrl: env.NEXT_PUBLIC_VERCEL_URL,
    nodeEnv: env.NEXT_PUBLIC_NODE_ENV,
  }),
};

export async function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

// LocalizedLayout provides middleware that allows getLocale to resolve locale
export default LocalizedNextComponent.build(
  Effect.fn("LocalizedLayout")(
    function* ({ children }) {
      yield* Effect.logDebug("Building");
      return <RootLayout locale={getLocale()}>{children}</RootLayout>;
    },
    (effect) =>
      effect.pipe(
        Effect.annotateLogs({
          operation: "LocalizedLayout",
        })
      )
  )
);
