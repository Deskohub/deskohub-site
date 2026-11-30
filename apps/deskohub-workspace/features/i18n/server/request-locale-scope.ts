import {
  type Locale,
  overwriteServerAsyncLocalStorage,
} from "@deskohub/i18n/paraglide/runtime";
import { createRequestLocaleScope } from "@deskohub/i18n/request-locale";

export const requestLocaleScope = createRequestLocaleScope<Locale>({
  overwriteServerAsyncLocalStorage,
});
