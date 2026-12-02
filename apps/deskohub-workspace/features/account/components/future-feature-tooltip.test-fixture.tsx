import { createRoot } from "react-dom/client";
import { Button } from "@/shared/components/ui/button";
import { FutureFeatureTooltip } from "./future-feature-tooltip";

function Fixture() {
  return (
    <div className="fixture-stage">
      <Button type="button">Before</Button>
      <FutureFeatureTooltip locale="cs-CZ">
        <Button disabled type="button">
          Unavailable action
        </Button>
      </FutureFeatureTooltip>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
