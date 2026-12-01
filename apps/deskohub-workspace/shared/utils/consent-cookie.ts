export type {
  ConsentCategory,
  ConsentCookieChoice,
  UnexpectedConsentCookieReason,
} from "@deskohub/workspace-domain/shared/utils/consent-cookie";
export {
  CONSENT_COOKIE_NAME,
  consentCategories,
  getAcceptedConsentCategoriesFromCookie,
  getConsentCookieValuesFromCookie,
  isConsentCategoryAcceptedInCookie,
  readConsentCookieChoice,
  toConsentCookieTimestamp,
} from "@deskohub/workspace-domain/shared/utils/consent-cookie";
