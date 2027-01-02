/**
 * Metro bundles `message-catalogs.web.ts` or `message-catalogs.native.ts`;
 * this file only gives TypeScript the shared signature.
 */
export {
  isCatalogLoaded,
  loadCatalog,
  readCatalog,
  subscribeCatalogs,
} from "./message-catalogs.native";
