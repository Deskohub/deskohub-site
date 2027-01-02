import { describe, expect, test } from "bun:test";
import { renderOnLocaleRoute } from "@/features/gallery/components/gallery-render.test-utils";
import { menuCategory, menuProduct } from "./menu-catalog.test-utils";
import { MenuClient } from "./menu-client";

const categories = [
  menuCategory({ id: "snacks", name: "Snacks" }),
  menuCategory({ id: "empty", name: "Empty" }),
  menuCategory({ id: "drinks", name: "Drinks" }),
];

const products = [
  menuProduct({ id: "chips", _categoryId: "snacks", name: "Chips" }),
  menuProduct({ id: "cola", _categoryId: "drinks", name: "Cola" }),
];

describe("MenuClient", () => {
  test("renders jump links for every non-empty category matching its section id", () => {
    const html = renderOnLocaleRoute(
      <MenuClient
        categories={categories}
        products={products}
        showPdfDownload={false}
      />
    );

    const hrefs = [...html.matchAll(/<a [^>]*href="(#[^"]+)"[^>]*>/g)].map(
      ([, href]) => href!
    );
    expect(hrefs).toHaveLength(2);
    for (const href of hrefs) {
      expect(html).toContain(`id="${href.slice(1)}"`);
    }
    expect(html).not.toContain("Empty");
  });
});
