"use client";

import {
  loadingDieBox,
  loadingDieFrame,
  loadingDieTiming,
} from "@deskohub/brand-motion/loading-die";
import { useEffect, useState } from "react";

const box = loadingDieBox("inPlace");

export function ButtonLoadingDie() {
  const [frameNumber, setFrameNumber] = useState(0);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let request = 0;

    function syncMotion() {
      cancelAnimationFrame(request);
      if (preference.matches) {
        setFrameNumber(0);
        return;
      }

      let start: number | undefined;
      function advance(now: number) {
        start ??= now;
        const { framesPerSecond, frameCount } = loadingDieTiming;
        setFrameNumber((((now - start) / 1000) * framesPerSecond) % frameCount);
        request = requestAnimationFrame(advance);
      }
      request = requestAnimationFrame(advance);
    }

    syncMotion();
    preference.addEventListener("change", syncMotion);
    return () => {
      cancelAnimationFrame(request);
      preference.removeEventListener("change", syncMotion);
    };
  }, []);

  const frame = loadingDieFrame("inPlace", frameNumber);
  return (
    <svg
      aria-hidden="true"
      data-button-loading-die=""
      viewBox={`0 0 ${box.width} ${box.height}`}
    >
      <g fill="currentColor" transform={frame.transform}>
        {frame.faces.map((face, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: The paths are ordered drawing slots.
          <path key={index} d={face} />
        ))}
      </g>
    </svg>
  );
}
