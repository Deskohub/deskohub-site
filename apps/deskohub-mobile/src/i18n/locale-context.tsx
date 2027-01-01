import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { AppLocale } from "./app-locale";
import {
  isCatalogLoaded,
  loadCatalog,
  subscribeCatalogs,
} from "./message-catalogs";

interface AppLocaleValue {
  readonly locale: AppLocale;
  /** Shows a locale the customer saved to their account. */
  readonly choose: (locale: AppLocale) => void;
}

const AppLocaleContext = createContext<AppLocaleValue | null>(null);

const cannotChoose = () => {
  throw new Error("This AppLocaleProvider shows a fixed locale.");
};

/** Whether the locale's messages have loaded; starts loading them if not. */
export const useCatalogLoaded = (locale: AppLocale): boolean => {
  const isLoaded = () => isCatalogLoaded(locale);
  const loaded = useSyncExternalStore(subscribeCatalogs, isLoaded, isLoaded);
  useEffect(() => {
    if (!loaded) void loadCatalog(locale);
  }, [loaded, locale]);
  return loaded;
};

/**
 * The locale whose messages can be shown for `locale`: itself once they have
 * loaded, until then the last one shown, or `undefined` before the first.
 */
const useReadableLocale = (locale: AppLocale): AppLocale | undefined => {
  const loaded = useCatalogLoaded(locale);
  const [shown, setShown] = useState(loaded ? locale : undefined);
  if (loaded && shown !== locale) setShown(locale);
  return loaded ? locale : shown;
};

/**
 * Gives screens the locale to show. The root passes the session's
 * (`useSessionLocale`) with its `choose`; tests pass a fixed locale. On the
 * web a locale's messages load on first use: nothing renders before the
 * first locale's have loaded, and a change keeps the shown locale until the
 * new one's have.
 */
export function AppLocaleProvider({
  locale,
  choose = cannotChoose,
  children,
}: {
  readonly locale: AppLocale;
  readonly choose?: (locale: AppLocale) => void;
  readonly children: ReactNode;
}) {
  const readable = useReadableLocale(locale);
  const value = useMemo(
    () => (readable === undefined ? null : { locale: readable, choose }),
    [readable, choose]
  );
  if (value === null) return null;
  return (
    <AppLocaleContext.Provider value={value}>
      {children}
    </AppLocaleContext.Provider>
  );
}

const useAppLocaleValue = (): AppLocaleValue => {
  const value = useContext(AppLocaleContext);
  if (value === null) {
    throw new Error("useAppLocale needs an AppLocaleProvider above it.");
  }
  return value;
};

/**
 * The app's locale, or `undefined` outside an `AppLocaleProvider`, for
 * building blocks such as `Text` that component tests render alone.
 */
export function useProvidedAppLocale(): AppLocale | undefined {
  return useContext(AppLocaleContext)?.locale;
}

export function useAppLocale(): AppLocale {
  return useAppLocaleValue().locale;
}

/** Shows a locale the customer saved to their account (`active-locale.ts`). */
export function useChooseAppLocale(): (locale: AppLocale) => void {
  return useAppLocaleValue().choose;
}
