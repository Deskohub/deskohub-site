"use client";

import { useLinkStatus } from "next/link";
import { useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useReducer,
  useTransition,
} from "react";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { cn } from "@/shared/utils";
import {
  type AdministrationHref,
  localizeAdministrationHref,
} from "./administration-href";
import { m } from "./i18n";

const ListLoadingContext = createContext(false);
const ChangeLoadingCountContext = createContext<(change: 1 | -1) => void>(
  () => undefined
);

/**
 * Tells the staff member, in sight and through a screen reader, that the list
 * on the page is loading again. It stays mounted across navigations, so the
 * message shows wherever the page is scrolled and ends with the navigation.
 */
export function AdministrationListLoadingProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const locale = useRouteLocale();
  const [count, changeCount] = useReducer(
    (current: number, change: 1 | -1) => current + change,
    0
  );
  const loading = count > 0;
  return (
    <ChangeLoadingCountContext value={changeCount}>
      <ListLoadingContext value={loading}>
        {children}
        <div
          className="pointer-events-none fixed inset-x-3 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 flex justify-center"
          data-slot="administration-list-loading"
          role="status"
        >
          {loading && (
            // The short wait keeps a list that loads at once from flashing.
            <p className="animate-in fade-in fill-mode-backwards max-w-full rounded-xl bg-navy-blue px-5 py-3 text-center text-sm font-semibold text-white shadow-toast delay-50 duration-75">
              {m.administrationLoadingList({}, { locale })}
            </p>
          )}
        </div>
      </ListLoadingContext>
    </ChangeLoadingCountContext>
  );
}

/** Reports that the page's list is loading for as long as `loading` holds. */
export function useReportListLoading(loading: boolean) {
  const changeCount = useContext(ChangeLoadingCountContext);
  useEffect(() => {
    if (!loading) return;
    changeCount(1);
    return () => changeCount(-1);
  }, [changeCount, loading]);
}

/** Whether `href` only changes the list's filters, order or page. */
const staysOnPage = (href: string) =>
  href.split(/[?#]/, 1)[0] === window.location.pathname;

/**
 * Inside a link: reports the list as loading while the link's navigation is
 * on its way, if it stays on the page. A link to another page has that page's
 * own loading state.
 */
export function ListLoadingLinkStatus({ href }: { readonly href: string }) {
  const { pending } = useLinkStatus();
  useReportListLoading(pending && staysOnPage(href));
  return null;
}

/**
 * Navigates from code, or from a link that goes away when it is followed, and
 * reports the list as loading just like a link does.
 */
export function useListNavigation() {
  const router = useRouter();
  const locale = useRouteLocale();
  const [pending, startNavigation] = useTransition();
  useReportListLoading(pending);
  return (href: AdministrationHref) => {
    const destination = localizeAdministrationHref(href, locale);
    if (staysOnPage(destination)) {
      startNavigation(() => router.push(destination));
    } else {
      router.push(destination);
    }
  };
}

/** A list's results: dimmed and marked busy while newer ones load. */
export function AdministrationListRegion({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const loading = useContext(ListLoadingContext);
  return (
    <div
      aria-busy={loading || undefined}
      className={cn(
        "transition-opacity duration-100",
        loading && "opacity-60 delay-50",
        className
      )}
    >
      {children}
    </div>
  );
}
