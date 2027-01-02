import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  getWorkspaceCanonicalUrl,
  workspaceSiteConstants,
} from "@deskohub/workspace-domain/shared/utils/site-constants";
import type { ReactNode } from "react";
import {
  Body,
  Container,
  Head,
  Html,
  Preview,
  pixelBasedPreset,
  Section,
  Tailwind,
  Text,
} from "react-email";

const { brand } = workspaceSiteConstants;
const { address } = workspaceSiteConstants.location;
const headerDieMarkUrl = getWorkspaceCanonicalUrl("/email/header-die-mark.png");

type WorkspaceEmailLayoutProps = {
  readonly children: ReactNode;
  /** Content below the address line, such as a campaign footer. */
  readonly footer?: ReactNode;
  readonly locale: Locale;
  readonly preview: string;
};

export function WorkspaceEmailLayout({
  children,
  footer,
  locale,
  preview,
}: WorkspaceEmailLayoutProps) {
  return (
    <Html lang={locale}>
      <Tailwind
        config={{
          presets: [pixelBasedPreset],
          theme: {
            extend: {
              borderRadius: {
                notice: "8px",
              },
              colors: {
                aquamarine: "#00df99",
                cream: "#f4f1ea",
                green: "#006b55",
                // Pale, so it stays readable on navy when a client swaps
                // light and dark; aquamarine stays bright on both.
                "header-mint": "#c6f6e2",
                ink: "#373a59",
                "ink-muted": "#565975",
                "ink-strong": "#1c1f3b",
                "ink-subtle": "#6b6e8a",
                navy: "#00024f",
                notice: "#fff8e1",
                "notice-border": "#ffd166",
                sand: "#e6ded2",
                sky: "#eef8ff",
              },
              fontFamily: {
                mono: [
                  "ui-monospace",
                  "SFMono-Regular",
                  "Menlo",
                  "Consolas",
                  "'Liberation Mono'",
                  "monospace",
                ],
              },
              fontSize: {
                caption: ["13px", { lineHeight: "20px" }],
                label: ["14px", { lineHeight: "22px" }],
                otp: ["32px", { lineHeight: "40px" }],
                value: ["16px", { lineHeight: "25px" }],
              },
              letterSpacing: {
                otp: "6px",
              },
            },
          },
        }}
      >
        <Head>
          <meta
            content="width=device-width, initial-scale=1.0"
            name="viewport"
          />
          {/* The email has one design; clients that ask keep it as it is. */}
          <meta content="light only" name="color-scheme" />
          <meta content="light only" name="supported-color-schemes" />
        </Head>
        <Preview>{preview}</Preview>
        <Body
          className="m-0 bg-cream px-2 py-4 text-navy sm:px-3 sm:py-8"
          style={{ fontFamily: "Arial, Helvetica, sans-serif" }}
        >
          {/* Lines break between words, and inside one only when it alone is
              wider than the line, such as a long ID, link, or address. */}
          <Container className="mx-auto w-full max-w-[600px] [overflow-wrap:anywhere]">
            <Section
              bgcolor="#00024f"
              className="rounded-t-[24px] bg-navy px-5 py-6 sm:px-8 sm:py-7"
              style={{
                backgroundImage: `url('${headerDieMarkUrl}')`,
                backgroundPosition: "right center",
                backgroundRepeat: "no-repeat",
                backgroundSize: "43% auto",
              }}
            >
              <Text className="m-0 text-[12px] font-bold leading-[16px] tracking-[2.6px] text-header-mint uppercase">
                Deskohub
              </Text>
              <Text className="m-0 mt-1 text-[20px] font-bold leading-[26px] text-white">
                Workspace
              </Text>
            </Section>
            <Section className="rounded-b-[24px] border border-[#e6ded2] border-t-0 bg-white px-5 py-6 sm:px-8 sm:py-8">
              {children}
            </Section>
            <Text className="m-0 px-5 pt-5 text-center text-[12px] leading-[18px] text-[#666983]">
              {[brand.name, address.street, address.city].join(" · ")}
            </Text>
            {footer}
          </Container>
        </Body>
      </Tailwind>
    </Html>
  );
}
