import { useEffect, useState } from "react";
import { holdCountdown } from "../hold-timer";

/** A hold counting down by the device's clock, as a gallery shows it. */
export const useLiveHold = (expiresAt: string) => {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const ticks = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(ticks);
  }, []);
  return holdCountdown(expiresAt, now);
};
