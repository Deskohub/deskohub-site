"use client";

import { brandLogoMark } from "@deskohub/brand-tokens";
import { useEffect, useRef } from "react";
import { usePrefersReducedMotion } from "@/shared/browser/use-prefers-reduced-motion";

const svgNamespace = "http://www.w3.org/2000/svg";
// Crop the resting mark to match the animation's painted size.
const restingViewBox = "46 60 197 209";

function animateLoadingDie(svg: SVGSVGElement) {
  let active = true;
  let request = 0;
  let animatedFaces: SVGGElement | undefined;
  const restingMark = svg.firstElementChild;

  import("@deskohub/brand-motion/loading-die").then(
    (animation) => {
      if (!active) return;
      const { width, height } = animation.loadingDieBox("inPlace");
      const { framesPerSecond } = animation.loadingDieTiming;
      const group = svg.ownerDocument.createElementNS(svgNamespace, "g");
      const paths = Array.from({ length: 20 }, () =>
        svg.ownerDocument.createElementNS(svgNamespace, "path")
      );
      group.append(...paths);
      svg.append(group);
      animatedFaces = group;
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      restingMark?.setAttribute("display", "none");

      let start: number | undefined;
      function advance(now: number) {
        start ??= now;
        const frame = animation.loadingDieFrame(
          "inPlace",
          ((now - start) / 1000) * framesPerSecond
        );
        group.setAttribute("transform", frame.transform);
        for (const [index, path] of paths.entries()) {
          path.setAttribute("d", frame.faces[index] ?? "");
        }
        request = requestAnimationFrame(advance);
      }
      advance(performance.now());
    },
    () => {
      // The resting logo remains visible if the animation chunk cannot load.
    }
  );

  return () => {
    active = false;
    cancelAnimationFrame(request);
    animatedFaces?.remove();
    restingMark?.removeAttribute("display");
    svg.setAttribute("viewBox", restingViewBox);
  };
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
  const reducedMotion = usePrefersReducedMotion();
  useEffect(() => {
    if (!reducedMotion && die.current) return animateLoadingDie(die.current);
  }, [reducedMotion]);

  useEffect(() => {
    const svg = die.current;
    const input = svg?.previousElementSibling;
    if (inputOverlay && svg && input) return alignInputOverlay(input, svg);
  }, [inputOverlay]);

  return (
    <svg
      aria-hidden="true"
      data-button-loading-die=""
      fill="currentColor"
      ref={die}
      viewBox={restingViewBox}
    >
      <path d={brandLogoMark.path} />
    </svg>
  );
}
