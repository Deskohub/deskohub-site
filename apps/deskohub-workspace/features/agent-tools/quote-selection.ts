// Registers the Next.js flag sources that the selection's release gates decide over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  completeSelectionFields,
  resolveQuoteSelection,
} from "@deskohub/workspace-backend/features/agent-tools/quote-selection";
