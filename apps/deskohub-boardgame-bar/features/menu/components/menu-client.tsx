"use client";

import type { DotyposCategory, DotyposProduct } from "@deskohub/dotypos";
import { m, setLocale } from "@/features/i18n";
import { useLocale } from "@/features/i18n/utils/use-locale";
import { siteConstants } from "@/shared/utils/constants";
import { formatCategory } from "../utils/format-menu-item";
import { MenuFooterNote } from "./menu-footer-note";
import { MenuOpeningHours } from "./menu-opening-hours";
import { MenuPDFDownload } from "./menu-pdf-download";
import { MenuSection, menuCategoryAnchorId } from "./menu-section";

interface MenuClientProps {
  products: DotyposProduct[];
  categories: DotyposCategory[];
  showPdfDownload: boolean;
}

export function MenuClient({
  products,
  categories,
  showPdfDownload,
}: MenuClientProps) {
  const locale = useLocale();
  setLocale(locale, { reload: false });

  const visibleCategories = categories.filter((category) =>
    products.some((product) => product._categoryId === category.id)
  );

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-16">
      {showPdfDownload && <MenuPDFDownload />}
      <MenuOpeningHours />

      {visibleCategories.length > 1 && (
        <nav
          aria-label={m["menu.categoriesNavigation"]({}, { locale })}
          className="mb-12 flex flex-wrap justify-center gap-2"
        >
          {visibleCategories.map((category) => {
            if (!category.id) return null;
            const formatted = formatCategory(category, locale);
            const emoji = siteConstants.menu.categoryEmojis[category.id];

            return (
              <a
                key={category.id}
                href={`#${menuCategoryAnchorId(category.id)}`}
                className="inline-flex max-w-full items-center gap-1.5 whitespace-normal rounded-full border border-green-400/30 bg-black/40 px-4 py-2 text-center text-sm font-medium text-gray-100 transition-colors hover:border-green-400 hover:text-green-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
              >
                {emoji && <span aria-hidden="true">{emoji}</span>}
                <span>{formatted.name}</span>
              </a>
            );
          })}
        </nav>
      )}

      {/* Display all categories in order */}
      {visibleCategories.map((category) => (
        <MenuSection
          key={category.id}
          category={category}
          products={products}
          emoji={
            category.id
              ? siteConstants.menu.categoryEmojis[category.id]
              : undefined
          }
        />
      ))}

      <MenuFooterNote />
    </div>
  );
}
