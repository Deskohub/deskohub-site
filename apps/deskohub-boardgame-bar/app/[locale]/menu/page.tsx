import { m } from "@/features/i18n";
import { LocalizedNextComponent } from "@/features/localization/localized-next-component";
import { MenuPage } from "@/features/menu";
import { metadata } from "@/shared/utils/metadata";

export const generateMetadata = metadata({
  title: (locale) => m["menu.pageTitle"]({}, { locale }),
  description: (locale) => m["menu.pageDescription"]({}, { locale }),
});

export default LocalizedNextComponent.build(MenuPage);
