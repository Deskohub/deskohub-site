import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { nextFontLocalFaces } from "./next-font-local.test-utils";
import { compileWorkspaceAppStyles } from "./workspace-app-styles.test-utils";

const appDirectory = resolve(import.meta.dir, "../..");
const localeFontsDirectory = join(appDirectory, "features/i18n");

/** Formats a CSS custom-property map for an HTML `style` attribute. */
export const formatHtmlStyle = (
  declarations: Readonly<Record<string, string | number | undefined>>
) =>
  Object.entries(declarations)
    .filter(([, value]) => value !== undefined)
    .map(
      ([property, value]) =>
        `${property}: ${String(value).replaceAll('"', "&quot;")}`
    )
    .join("; ");

/**
 * Loads the brand font, every mocked locale face, and the compiled Workspace
 * Tailwind stylesheet so real-browser component tests measure production
 * typography and layout.
 */
export const loadWorkspaceBrowserStyles = async () => {
  const brandFont = await readFile(
    join(appDirectory, "assets/fonts/Sculpin/regular.woff2")
  );
  const localeFaces = await Promise.all(
    [...nextFontLocalFaces].flatMap(([family, { sources, declarations }]) =>
      sources.map(
        async ({ path, weight = "400" }) =>
          `@font-face { font-family: ${family}; font-weight: ${weight}; src: url(data:font/woff2;base64,${(await readFile(resolve(localeFontsDirectory, path))).toString("base64")}) format("woff2"); ${declarations.map(({ prop, value }) => `${prop}: ${value};`).join(" ")} }`
      )
    )
  );
  return `@font-face { font-family: "Sculpin"; font-weight: 300 900; src: url(data:font/woff2;base64,${brandFont.toString("base64")}) format("woff2"); }
${localeFaces.join("\n")}
:root { --font-sculpin: "Sculpin"; }
${await compileWorkspaceAppStyles()}`;
};

type PageTextFitOptions = {
  /** Also check every visible element box against the viewport, not only controls and text. */
  readonly checkAllBoxes?: boolean;
  /** Minimum column width in `em` for running-text paragraphs (`<p>`). */
  readonly minParagraphWidthEm?: number;
  /** Root element selector to measure inside. */
  readonly rootSelector: string;
};

/**
 * Measures visible boxes, text nodes, button/link padding, nearest horizontal
 * clipping ancestors, and running-text line lengths inside `rootSelector`.
 */
export const measurePageTextFit = (page: Page, options: PageTextFitOptions) =>
  page.evaluate(
    ({ checkAllBoxes, minParagraphWidthEm, rootSelector }) => {
      const viewportWidth = document.documentElement.clientWidth;
      const problems: string[] = [];
      const root = document.querySelector(rootSelector);
      if (!root) {
        return {
          docOverflow: document.documentElement.scrollWidth - viewportWidth,
          problems: [`missing-root:${rootSelector}`],
        };
      }

      const checkBounds = (
        element: Element,
        left: number,
        right: number,
        sample: string
      ) => {
        if (left < -1.5 || right > viewportWidth + 1.5) {
          problems.push(
            `viewport:${element.tagName.toLowerCase()}:${Math.round(Math.max(right - viewportWidth, -left))}:${sample}`
          );
        }
        for (
          let parent = element.parentElement;
          parent && parent !== document.body;
          parent = parent.parentElement
        ) {
          if (
            !/hidden|clip|auto|scroll/.test(getComputedStyle(parent).overflowX)
          ) {
            continue;
          }
          const box = parent.getBoundingClientRect();
          if (left < box.left - 2 || right > box.right + 2) {
            problems.push(
              `clip:${element.tagName.toLowerCase()}:${Math.round(Math.max(right - box.right, box.left - left))}:${sample}`
            );
          }
          break;
        }
      };

      const checkControlPadding = (element: Element, rect: DOMRect) => {
        const style = getComputedStyle(element);
        const contentLeft =
          rect.left +
          Number.parseFloat(style.borderLeftWidth) +
          Number.parseFloat(style.paddingLeft);
        const contentRight =
          rect.right -
          Number.parseFloat(style.borderRightWidth) -
          Number.parseFloat(style.paddingRight);
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        for (
          let node = walker.nextNode();
          node !== null;
          node = walker.nextNode()
        ) {
          const text = node.textContent?.trim();
          if (!text) continue;
          const owner = node.parentElement;
          if (!owner || owner.closest(".sr-only,[aria-hidden=true]")) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const textRect = range.getBoundingClientRect();
          if (textRect.width <= 0) continue;
          const over = Math.max(
            contentLeft - textRect.left,
            textRect.right - contentRight
          );
          if (over > 1.5) {
            problems.push(
              `padding:${element.tagName.toLowerCase()}:${Math.round(over)}:${text.slice(0, 30)}`
            );
          }
        }
      };

      const elements = root.querySelectorAll(checkAllBoxes ? "*" : "a, button");
      for (const element of elements) {
        if (
          !element.checkVisibility({ visibilityProperty: true }) ||
          element.closest(".sr-only,[aria-hidden=true]")
        ) {
          continue;
        }
        const rect = element.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) continue;
        if (checkAllBoxes) {
          if (rect.left < -1.5 || rect.right > viewportWidth + 1.5) {
            problems.push(
              `box:${element.tagName.toLowerCase()}:${Math.round(Math.max(rect.right - viewportWidth, -rect.left))}:${element.textContent?.trim().slice(0, 30) ?? ""}`
            );
          }
        } else {
          checkBounds(
            element,
            rect.left,
            rect.right,
            element.textContent?.trim().slice(0, 30) ?? ""
          );
        }
        if (/^(A|BUTTON)$/.test(element.tagName)) {
          checkControlPadding(element, rect);
        }
      }

      if (minParagraphWidthEm !== undefined) {
        for (const paragraph of root.querySelectorAll("p")) {
          if (
            !paragraph.checkVisibility({ visibilityProperty: true }) ||
            paragraph.closest(".sr-only,[aria-hidden=true]")
          ) {
            continue;
          }
          const text = paragraph.textContent?.trim() ?? "";
          if (text.length < 8) continue;
          const rect = paragraph.getBoundingClientRect();
          const fontSize =
            Number.parseFloat(getComputedStyle(paragraph).fontSize) || 16;
          if (rect.width < fontSize * minParagraphWidthEm) {
            problems.push(
              `narrow(${Math.round(rect.width)}px/${(rect.width / fontSize).toFixed(1)}em):p:${text.slice(0, 30)}`
            );
          }
        }
      }

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (
        let node = walker.nextNode();
        node !== null;
        node = walker.nextNode()
      ) {
        const text = node.textContent?.trim();
        if (!text) continue;
        const owner = node.parentElement;
        if (
          !owner?.checkVisibility({ visibilityProperty: true }) ||
          owner.closest(".sr-only,[aria-hidden=true]")
        ) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        const textRect = range.getBoundingClientRect();
        if (textRect.width <= 0 || textRect.height <= 0) continue;
        checkBounds(owner, textRect.left, textRect.right, text.slice(0, 30));
      }

      return {
        docOverflow: document.documentElement.scrollWidth - viewportWidth,
        problems: problems.slice(0, 10),
      };
    },
    {
      checkAllBoxes: options.checkAllBoxes ?? false,
      minParagraphWidthEm: options.minParagraphWidthEm,
      rootSelector: options.rootSelector,
    }
  );
