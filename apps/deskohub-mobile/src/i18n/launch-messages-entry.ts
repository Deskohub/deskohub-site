// Expo installs the loader for split files. The runtime comes before it, as in
// Expo Router's entry.
import "@expo/metro-runtime";
import "expo";
import { launchCatalogLocales } from "./launch-catalog-locales";
import { loadCatalog } from "./message-catalogs";

// Imported by the app entry, so on the web the launch's messages download
// beside the first screen's code, not after it has rendered.
for (const locale of launchCatalogLocales()) void loadCatalog(locale);
