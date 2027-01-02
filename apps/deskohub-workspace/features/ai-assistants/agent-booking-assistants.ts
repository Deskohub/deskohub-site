import { customerMcpServerUrl } from "@/features/account/customer-agent-routes";
import { getWorkspacePageUrl, type Locale, m } from "@/features/i18n";

/** The assistants the agent booking picker offers, in display order. */
export const agentBookingAssistants = ["claude", "chatgpt", "grok"] as const;

export type AgentBookingAssistant = (typeof agentBookingAssistants)[number];

/**
 * Where each assistant's own documentation has the customer add an MCP
 * server. No assistant documents adding one from a chat.
 */
export const assistantSettingsUrls: Readonly<
  Record<AgentBookingAssistant, string>
> = {
  claude: "https://claude.ai/customize/connectors",
  chatgpt: "https://chatgpt.com/plugins",
  grok: "https://grok.com/connectors",
};

const assistantNames: Readonly<Record<AgentBookingAssistant, string>> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  grok: "Grok",
};

/** The assistant's product name, the same in every locale. */
export const getAssistantName = (assistant: AgentBookingAssistant): string =>
  assistantNames[assistant];

/**
 * The assistants any customer can connect. ChatGPT takes a custom MCP server
 * only on its Business, Enterprise and Edu plans.
 */
export type ConnectableAssistant = Exclude<AgentBookingAssistant, "chatgpt">;

export const isConnectableAssistant = (
  assistant: AgentBookingAssistant
): assistant is ConnectableAssistant => assistant !== "chatgpt";

/** The link tags the connector steps wrap words in, and their targets. */
export const assistantSettingsLinks = {
  claudeSettings: assistantSettingsUrls.claude,
  chatGptSettings: assistantSettingsUrls.chatgpt,
  grokSettings: assistantSettingsUrls.grok,
} as const;

/** How to add the customer MCP server to the assistant and try it. */
export const getConnectorGuide = (
  assistant: ConnectableAssistant,
  locale: Locale
): { readonly steps: ReadonlyArray<string>; readonly plans: string } =>
  ({
    claude: {
      steps: [
        m.aiAssistantsClaudeStepOpen({}, { locale }),
        m.aiAssistantsClaudeStepAdd({}, { locale }),
        m.aiAssistantsClaudeStepAsk({}, { locale }),
      ],
      plans: m.aiAssistantsClaudePlans({}, { locale }),
    },
    grok: {
      steps: [
        m.aiAssistantsGrokStepOpen({}, { locale }),
        m.aiAssistantsGrokStepAdd({}, { locale }),
        m.aiAssistantsGrokStepAsk({}, { locale }),
      ],
      plans: m.aiAssistantsGrokPlans({}, { locale }),
    },
  })[assistant];

/**
 * Asks an agent that can set up its own MCP servers to connect the customer
 * MCP server and say what it can do for a Deskohub Workspace customer.
 */
export const getAgentBookingInstruction = (locale: Locale): string =>
  m.agentBookingInstruction({ mcpServerUrl: customerMcpServerUrl }, { locale });

/** A new ChatGPT chat with a question about Deskohub Workspace in it. */
export const getChatGptQuestionUrl = (locale: Locale): string => {
  const question = m.agentBookingQuestion(
    { siteUrl: getWorkspacePageUrl("/") },
    { locale }
  );
  return `https://chatgpt.com/?q=${encodeURIComponent(question)}`;
};
