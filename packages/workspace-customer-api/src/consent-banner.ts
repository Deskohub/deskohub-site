/**
 * The site's cookie consent banner revision, the value of the Workspace's
 * `getConsentBannerRevision()`. A consent cookie holds a choice for the site,
 * its server and the app's web bundle (which share the cookie on one origin)
 * only when saved under this revision. It changes whenever the privacy notice
 * or cookie policy changes in any locale; the Workspace's test of
 * `getConsentBannerRevision` pins it to this value, so the two never differ.
 */
export const consentBannerRevision = 198977354824757;

/**
 * The cookie that holds the device's consent choice on the site's origin.
 * Better Auth sees it on sign-in, so the account takes over the device's
 * analytics choice.
 */
export const consentCookieName = "cc_cookie";

/**
 * Request header on Workspace Customer API requests conveying that this client
 * currently holds active local analytics consent under `consentBannerRevision`
 * (sent as `String(consentBannerRevision)`). Clients send it only to the
 * configured Workspace API origin when local analytics consent is active and
 * settled for the signed-in account, and omit it while undecided, pending,
 * held, invalid, withdrawn, stale, anonymous, or for another account. The
 * server resolves the authenticated customer and verifies the account's
 * current consent ledger grant itself.
 */
export const customerAnalyticsConsentHeader = "x-deskohub-analytics-consent";
