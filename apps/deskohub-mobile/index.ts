// The app entry. Sign-in secrets leave the address bar (web) before Expo
// Router, BotID or any other script loads and reads it.
import "./src/auth/auth-location-entry";
// Hermes has no Intl.PluralRules; plural messages need one.
import "./src/i18n/plural-rules-entry";
// The web downloads its messages beside the first screen's code.
import "./src/i18n/launch-messages-entry";
import "expo-router/entry";
