import { describe, expect, test } from "bun:test";
import {
  elementTree,
  findAll,
  flatStyle,
  hostTree,
} from "../../ui/testing/element-tree";
import { BookingArtwork } from "./booking-artwork";
import { SpaceIllustration, TeamTableIllustration } from "./space-illustration";

const drawing = (props: Parameters<typeof SpaceIllustration>[0]) => {
  const tree = hostTree(elementTree(SpaceIllustration, props));
  const [image] = findAll(tree, "Image");
  return flatStyle(image?.props.style);
};

describe("Team Table artwork", () => {
  test.each(["hero", "offer"] as const)(
    "sizes the %s from its frame",
    (placement) => {
      const tree = hostTree(elementTree(TeamTableIllustration, { placement }));
      const [frame] = findAll(tree, "View");
      const [image] = findAll(tree, "Image");
      expect(frame?.props["aria-hidden"]).toBe(true);
      expect(flatStyle(frame?.props.style).aspectRatio).toBeCloseTo(4 / 3);
      expect(flatStyle(image?.props.style)).toMatchObject({
        width: "100%",
        height: "100%",
      });
      expect(image?.props.source).toBe(
        require("../../../assets/images/booking/team-table.webp")
      );
    }
  );

  test("keeps the complete table on the checkout surface", () => {
    const tree = hostTree(
      elementTree(BookingArtwork, {
        product: { family: "table" },
        placement: "checkout",
      })
    );
    const [frame] = findAll(tree, "View");
    expect(flatStyle(frame?.props.style).backgroundColor).toBeUndefined();
    const [image] = findAll(tree, "Image");
    expect(image?.props.resizeMode).toBe("contain");
    expect(image?.props.source).toBe(
      require("../../../assets/images/booking/team-table.webp")
    );
  });
});

describe("SpaceIllustration", () => {
  test("enlarges the office to 140% of a full-width box, cropping only its top", () => {
    const style = drawing({ family: "office", height: 100 });
    expect(style.height).toBeCloseTo(140);
    expect(style.top).toBeCloseTo(-40);
  });

  test("enlarges the meeting room, cropping 8% of the box off its bottom", () => {
    const style = drawing({
      family: "meeting-room",
      height: 100,
    });
    expect(style.height).toBeCloseTo(140);
    expect((style.top as number) + (style.height as number)).toBeCloseTo(108);
  });

  test("is hidden from assistive tech", () => {
    const tree = hostTree(
      elementTree(SpaceIllustration, {
        family: "office",
        height: 104,
      })
    );
    const [box] = findAll(tree, "View");
    expect(box?.props["aria-hidden"]).toBe(true);
  });
});
