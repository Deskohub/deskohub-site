"use client";

import type { ComponentProps } from "react";
import { GuardedLink } from "@/shared/components/guarded-link";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import {
  type AdministrationHref,
  localizeAdministrationHref,
} from "./administration-href";
import { ListLoadingLinkStatus } from "./list-loading";

/**
 * Links an administration path from `administrationHref` to its page in the
 * current route locale, asking before leaving an editor with unsaved changes.
 * One that reloads the page's own list shows that the list is loading.
 */
export function AdministrationLink({
  children,
  href,
  ...props
}: Omit<ComponentProps<typeof GuardedLink>, "href"> & {
  readonly href: AdministrationHref;
}) {
  const locale = useRouteLocale();
  const localizedHref = localizeAdministrationHref(href, locale);
  return (
    <GuardedLink {...props} href={localizedHref} prefetch={false}>
      {children}
      <ListLoadingLinkStatus href={localizedHref} />
    </GuardedLink>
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
