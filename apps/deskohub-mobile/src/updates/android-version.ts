import { nativeBuildVersion } from "expo-application";
import { Platform } from "react-native";

export const androidVersion =
  Platform.OS === "android" &&
  !__DEV__ &&
  nativeBuildVersion &&
  /^[1-9]\d*$/.test(nativeBuildVersion)
    ? nativeBuildVersion
    : undefined;
