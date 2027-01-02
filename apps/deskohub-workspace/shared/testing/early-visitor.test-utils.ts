import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";

/**
 * Renders `page` as the server sends it, fills in every field a visitor can
 * edit, and only then runs the page's scripts. `entries` holds the text per
 * field name; a field without one fails the test, so that none is forgotten.
 * Returns the container and what the fields show afterwards.
 */
export const visitEarly = async (
  page: ReactElement,
  entries: Readonly<Record<string, string>>
) => {
  // React DOM must load after the test registered its DOM.
  const { act, render } = await import("@testing-library/react");
  const container = document.createElement("div");
  document.body.append(container);
  container.innerHTML = renderToString(page);

  const fields = () =>
    Array.from(
      container.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
        "form :is(input, select, textarea)"
      )
    ).filter(
      (field) =>
        !field.matches(
          "[type=hidden], [aria-hidden=true], [readonly], [disabled], fieldset[disabled] *"
        )
    );
  const names = fields().map((field) => field.name);
  if (names.toSorted().join() !== Object.keys(entries).toSorted().join()) {
    throw new Error(`The page lets a visitor edit: ${names.join(", ")}.`);
  }
  for (const field of fields()) field.value = entries[field.name] ?? "";

  await act(async () => {
    render(page, { container, hydrate: true });
  });
  return {
    container,
    shown: () =>
      Object.fromEntries(fields().map((field) => [field.name, field.value])),
  };
};
