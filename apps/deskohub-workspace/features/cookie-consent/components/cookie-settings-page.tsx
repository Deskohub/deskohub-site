"use client";

import { useRef, useState } from "react";
import {
  type ConsentCategory,
  useVisitorConsent,
  visitorConsent,
} from "@/features/cookie-consent";
import { type Locale, m } from "@/features/i18n";
import { PreferenceRow } from "@/shared/components/ui/preference-row";
import { Switch } from "@/shared/components/ui/switch";
import { consentCategories } from "@/shared/utils/consent-cookie";

const categoryMessageGetters = {
  necessary: {
    title: m.cookieSettingsNecessaryTitle,
    description: m.cookieSettingsNecessaryDescription,
  },
  analytics: {
    title: m.cookieSettingsAnalyticsTitle,
    description: m.cookieSettingsAnalyticsDescription,
  },
  marketing: {
    title: m.cookieSettingsMarketingTitle,
    description: m.cookieSettingsMarketingDescription,
  },
  preferences: {
    title: m.cookieSettingsPreferencesTitle,
    description: m.cookieSettingsPreferencesDescription,
  },
} as const;

export interface CookieSettingsProps {
  readonly locale: Locale;
}

export function CookieSettings({ locale }: CookieSettingsProps) {
  const preferences = {
    necessary: true,
    analytics: useVisitorConsent("analytics"),
    marketing: useVisitorConsent("marketing"),
    preferences: useVisitorConsent("preferences"),
  } satisfies Record<ConsentCategory, boolean>;
  const [pendingCategories, setPendingCategories] = useState<
    ReadonlySet<ConsentCategory>
  >(() => new Set<ConsentCategory>());
  const [erroredCategory, setErroredCategory] =
    useState<ConsentCategory | null>(null);
  const pendingCategoriesRef = useRef(new Set<ConsentCategory>());

  const handleToggle = (category: ConsentCategory, nextChecked: boolean) => {
    if (category === "necessary") return;
    if (pendingCategoriesRef.current.has(category)) return;

    setErroredCategory(null);
    pendingCategoriesRef.current.add(category);
    setPendingCategories(new Set(pendingCategoriesRef.current));
    void Promise.resolve().then(async () => {
      try {
        await (nextChecked
          ? visitorConsent.accept(category)
          : visitorConsent.reject(category));
      } catch {
        setErroredCategory(category);
      } finally {
        pendingCategoriesRef.current.delete(category);
        setPendingCategories(new Set(pendingCategoriesRef.current));
      }
    });
  };

  // The four category rows only: composing them into a preference-row group
  // is the owning screen's presentation decision, not this feature's.
  return (
    <>
      {consentCategories.map((category) => (
        <CookieCategoryRow
          key={category}
          category={category}
          locale={locale}
          checked={preferences[category]}
          pending={pendingCategories.has(category)}
          errored={erroredCategory === category}
          onToggle={(nextChecked) => handleToggle(category, nextChecked)}
        />
      ))}
    </>
  );
}

type CookieCategoryRowProps = {
  category: ConsentCategory;
  locale: Locale;
  checked: boolean;
  pending: boolean;
  errored: boolean;
  onToggle: (checked: boolean) => void;
};

function CookieCategoryRow({
  category,
  locale,
  checked,
  pending,
  errored,
  onToggle,
}: CookieCategoryRowProps) {
  const messages = categoryMessageGetters[category];
  const switchId = `cookie-category-${category}`;
  const descriptionId = `${switchId}-description`;
  const titleId = `${switchId}-title`;

  return (
    <PreferenceRow
      control={
        <Switch
          id={switchId}
          checked={checked}
          onCheckedChange={onToggle}
          disabled={category === "necessary" || pending}
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
        />
      }
      description={messages.description({}, { locale })}
      descriptionId={descriptionId}
      title={messages.title({}, { locale })}
      titleId={titleId}
    >
      {errored && (
        <p
          role="alert"
          className="text-sm font-semibold leading-6 text-burned-orange-ink"
        >
          {m.errorPageTitle({}, { locale })}
        </p>
      )}
    </PreferenceRow>
  );
}
