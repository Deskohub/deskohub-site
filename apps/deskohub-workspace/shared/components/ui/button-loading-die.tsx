"use client";

import {
  loadingDieBox,
  loadingDieFrame,
  loadingDieTiming,
} from "@deskohub/brand-motion/loading-die";
import { useEffect, useRef, useState } from "react";

const box = loadingDieBox("inPlace");

export function ButtonLoadingDie({
  inputOverlay = false,
}: {
  readonly inputOverlay?: boolean;
}) {
  const die = useRef<SVGSVGElement>(null);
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

  useEffect(() => {
    const svg = die.current;
    const input = svg?.previousElementSibling;
    if (!inputOverlay || !svg || !input) return;

    // Keep the input as the flex or grid item. Only the decorative SVG
    // moves, including when the input shifts inside a scrolling container.
    let x = 0;
    let y = 0;
    let request = 0;
    function align(control: Element, indicator: SVGSVGElement) {
      const field = control.getBoundingClientRect();
      const icon = indicator.getBoundingClientRect();
      const style = getComputedStyle(indicator);
      if (field.width && field.height && icon.width && icon.height) {
        const scaleX = icon.width / Number.parseFloat(style.width);
        const scaleY = icon.height / Number.parseFloat(style.height);
        x += (field.x - icon.x + (field.width - icon.width) / 2) / scaleX;
        y += (field.y - icon.y + (field.height - icon.height) / 2) / scaleY;
        indicator.style.translate = `${x}px ${y}px`;
        indicator.style.color = getComputedStyle(control).color;
        indicator.style.visibility = "visible";
      } else {
        indicator.style.visibility = "hidden";
      }
      request = requestAnimationFrame(() => align(control, indicator));
    }

    align(input, svg);
    return () => cancelAnimationFrame(request);
  }, [inputOverlay]);

  const frame = loadingDieFrame("inPlace", frameNumber);
  return (
    <svg
      aria-hidden="true"
      ref={die}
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
