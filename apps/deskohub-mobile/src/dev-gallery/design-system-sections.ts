import type { ComponentType } from "react";
import { ButtonsSection } from "../ui/gallery/buttons-section";
import { FeedbackSection } from "../ui/gallery/feedback-section";
import { FieldsSection } from "../ui/gallery/fields-section";
import { FoundationSection } from "../ui/gallery/foundation-section";
import { NavigationSection } from "../ui/gallery/navigation-section";
import { OverlaysSection } from "../ui/gallery/overlays-section";
import { RowsSection } from "../ui/gallery/rows-section";
import { SelectionSection } from "../ui/gallery/selection-section";
import { StatusSection } from "../ui/gallery/status-section";
import { UpdateOfferSection } from "../updates/update-offer-gallery-section";

/**
 * The design-system gallery's sections, including feature-owned ones such
 * as the update offer, which src/ui cannot import.
 *
 * Listed in board order (boards 00b–00e), by URL key.
 */
export const gallerySections = [
  {
    key: "foundation",
    title: "Colour, type and icons",
    Section: FoundationSection,
  },
  { key: "buttons", title: "Buttons", Section: ButtonsSection },
  { key: "fields", title: "Text fields", Section: FieldsSection },
  { key: "selection", title: "Selection controls", Section: SelectionSection },
  {
    key: "rows",
    title: "Cards, rows and section headers",
    Section: RowsSection,
  },
  { key: "status", title: "Notices and badges", Section: StatusSection },
  {
    key: "feedback",
    title: "Toast, empty states, skeletons, loading",
    Section: FeedbackSection,
  },
  { key: "update-offer", title: "Update offer", Section: UpdateOfferSection },
  {
    key: "navigation",
    title: "App bar and masthead",
    Section: NavigationSection,
  },
  {
    key: "overlays",
    title: "Dialog and bottom sheet",
    Section: OverlaysSection,
  },
] as const satisfies ReadonlyArray<{
  readonly key: string;
  readonly title: string;
  readonly Section: ComponentType;
}>;

export type GallerySectionKey = (typeof gallerySections)[number]["key"];
