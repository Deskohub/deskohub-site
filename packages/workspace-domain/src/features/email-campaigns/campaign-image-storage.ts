/** The width of the template's body column, in CSS pixels. */
export const campaignBodyColumnWidth = 534;

/**
 * The widest picture a body image is stored at: twice the body column, sharp
 * on high-density screens and no heavier than needed, since every recipient
 * downloads it.
 */
export const campaignImageMaxWidth = 2 * campaignBodyColumnWidth;

/** Campaign body images live under this folder, one subfolder per environment. */
export const campaignImageFolderRoot = "email-campaigns";

/** The Cloudinary folder the campaign editor uploads body images to. */
export const campaignImageFolder = (environment: string): string =>
  `${campaignImageFolderRoot}/${environment}`;
