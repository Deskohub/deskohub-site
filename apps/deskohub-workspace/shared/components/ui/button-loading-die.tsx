"use client";

import { brandLogoMark } from "@deskohub/brand-tokens";
import { useEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "@/shared/browser/use-prefers-reduced-motion";

type LoadingDieMotion = typeof import("@deskohub/brand-motion/loading-die");

function useLoadingDieMotion() {
  const reducedMotion = usePrefersReducedMotion();
  const [motion, setMotion] = useState<LoadingDieMotion>();
  const [frameNumber, setFrameNumber] = useState(0);

  useEffect(() => {
    if (reducedMotion) return;
    let active = true;
    let request = 0;

    import("@deskohub/brand-motion/loading-die").then(
      (animation) => {
        if (!active) return;
        setMotion(animation);
        let start: number | undefined;
        function advance(now: number) {
          start ??= now;
          const { framesPerSecond, frameCount } = animation.loadingDieTiming;
          setFrameNumber(
            (((now - start) / 1000) * framesPerSecond) % frameCount
          );
          request = requestAnimationFrame(advance);
        }
        request = requestAnimationFrame(advance);
      },
      () => {
        // The resting logo remains visible if the animation chunk cannot load.
      }
    );

    return () => {
      active = false;
      cancelAnimationFrame(request);
    };
  }, [reducedMotion]);

  return reducedMotion ? undefined : { motion, frameNumber };
}

function alignInputOverlay(input: Element, die: SVGSVGElement) {
  // The input remains the flex or grid item. Only the decorative SVG moves.
  const anchored =
    CSS.supports("anchor-scope", "--loading-input") &&
    CSS.supports("position-area", "center");
  let x = 0;
  let y = 0;
  const align = () => {
    const field = input.getBoundingClientRect();
    const icon = die.getBoundingClientRect();
    if (!(field.width && field.height && icon.width && icon.height)) {
      die.style.visibility = "hidden";
      return;
    }

    if (!anchored) {
      const metrics = getComputedStyle(die);
      const scaleX = icon.width / Number.parseFloat(metrics.width);
      const scaleY = icon.height / Number.parseFloat(metrics.height);
      x += (field.x - icon.x + (field.width - icon.width) / 2) / scaleX;
      y += (field.y - icon.y + (field.height - icon.height) / 2) / scaleY;
      die.style.translate = `${x}px ${y}px`;
    }
    const style = getComputedStyle(input);
    die.style.color = style.color;
    die.style.zIndex = style.zIndex === "auto" ? "0" : style.zIndex;
    die.style.visibility = "visible";
  };

  const observer = new ResizeObserver(align);
  observer.observe(input);
  if (input.parentElement?.parentElement) {
    observer.observe(input.parentElement.parentElement);
  }
  // Legacy browsers need a realignment when content moves the input
  // without changing its size, such as a disclosure opening above it.
  const layoutObserver = anchored
    ? undefined
    : new MutationObserver((records) => {
        if (
          records.some(
            ({ target }) =>
              target instanceof Element &&
              !target.closest("[data-button-loading-die]")
          )
        ) {
          align();
        }
      });
  layoutObserver?.observe(document.body, {
    attributes: true,
    childList: true,
    subtree: true,
  });
  window.addEventListener("resize", align);
  window.addEventListener("scroll", align, true);
  align();
  return () => {
    observer.disconnect();
    layoutObserver?.disconnect();
    window.removeEventListener("resize", align);
    window.removeEventListener("scroll", align, true);
  };
}

export function ButtonLoadingDie({
  inputOverlay = false,
}: {
  readonly inputOverlay?: boolean;
}) {
  const die = useRef<SVGSVGElement>(null);
  const animation = useLoadingDieMotion();

  useEffect(() => {
    const svg = die.current;
    const input = svg?.previousElementSibling;
    if (inputOverlay && svg && input) return alignInputOverlay(input, svg);
  }, [inputOverlay]);

  const motion = animation?.motion;
  const box = motion?.loadingDieBox("inPlace");
  const frame = animation?.motion?.loadingDieFrame(
    "inPlace",
    animation.frameNumber
  );

  return (
    <svg
      aria-hidden="true"
      data-button-loading-die=""
      ref={die}
      // Crop the resting mark to match the animation's painted size.
      viewBox={box ? `0 0 ${box.width} ${box.height}` : "46 60 197 209"}
    >
      {frame ? (
        <g fill="currentColor" transform={frame.transform}>
          {frame.faces.map((face, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: The paths are ordered drawing slots.
            <path key={index} d={face} />
          ))}
        </g>
      ) : (
        <path d={brandLogoMark.path} fill="currentColor" />
      )}
    </svg>
  );
}
