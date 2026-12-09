/**
 * The site's cookie consent banner revision, the value of the Workspace's
 * `getConsentBannerRevision()`. A consent cookie holds a choice for the site,
 * its server and the app's web bundle (which share the cookie on one origin)
 * only when saved under this revision. It changes whenever the privacy notice
 * or cookie policy changes in any locale; the Workspace's test of
 * `getConsentBannerRevision` pins it to this value, so the two never differ.
 */
export const consentBannerRevision = 153850541463746;

/**
 * The cookie that holds the device's consent choice on the site's origin.
 * Better Auth sees it on sign-in, so the account takes over the device's
 * analytics choice.
 */
export const consentCookieName = "cc_cookie";
