export type {
  ConsentCategory,
  ConsentCookieChoice,
} from "@deskohub/workspace-domain/shared/utils/consent-cookie";
export {
  CONSENT_COOKIE_NAME,
  consentCategories,
  getAcceptedConsentCategoriesFromCookie,
  getConsentCookieValuesFromCookie,
  readConsentCookieChoice,
  toConsentCookieTimestamp,
} from "@deskohub/workspace-domain/shared/utils/consent-cookie";
