import type { PropsWithChildren } from "react";
import { m } from "@/features/i18n";
import { metadata } from "@/shared/utils/metadata";

export const generateMetadata = metadata({
  title: (locale) => m["cookieSettings.title"]({}, { locale }),
  description: (locale) => m["cookieSettings.description"]({}, { locale }),
});

export default function CookieSettingsLayout({ children }: PropsWithChildren) {
  return children;
}
