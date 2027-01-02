"use client";

import type { ComponentProps } from "react";
import { GuardedLink } from "@/shared/components/guarded-link";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import {
  type AdministrationHref,
  localizeAdministrationHref,
} from "./administration-href";

/**
 * Links an administration path from `administrationHref` to its page in the
 * current route locale, asking before leaving an editor with unsaved changes.
 */
export function AdministrationLink({
  href,
  ...props
}: Omit<ComponentProps<typeof GuardedLink>, "href"> & {
  readonly href: AdministrationHref;
}) {
  const locale = useRouteLocale();
  return (
    <GuardedLink
      {...props}
      href={localizeAdministrationHref(href, locale)}
      prefetch={false}
    />
  );
}

/** A linked summary of a related record on an administration detail page. */
export function AdministrationRecordLink(
  props: Omit<ComponentProps<typeof AdministrationLink>, "className">
) {
  return (
    <AdministrationLink
      {...props}
      className="block rounded-lg px-3 py-3 hover:bg-navy-blue/[0.035]"
    />
  );
}
