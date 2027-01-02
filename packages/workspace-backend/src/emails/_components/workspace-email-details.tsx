import { Fragment } from "react";
import { Column, Link, Row, Section, Text } from "react-email";
import type { WorkspaceEmailDetail } from "../workspace-email-detail";

export function WorkspaceEmailDetails({
  details,
}: {
  readonly details: readonly WorkspaceEmailDetail[];
}) {
  return (
    <Section className="mt-6 overflow-hidden rounded-2xl border border-[#e6e9f3]">
      {details.map((detail, index) => (
        <Row
          key={`${detail.label}-${detail.value}`}
          style={{
            borderBottom:
              index === details.length - 1 ? undefined : "1px solid #e6e9f3",
          }}
        >
          <Column className="block px-4 pt-3 align-top sm:table-cell sm:w-[36%] sm:pb-3">
            <Text className="m-0 text-[13px] font-bold leading-[20px] text-[#565975]">
              {detail.label}
            </Text>
          </Column>
          <Column className="block px-4 pt-0.5 pb-3 align-top sm:table-cell sm:pt-3">
            <Text className="m-0 text-[14px] leading-[20px] text-navy">
              {detail.href ? (
                <Link
                  className="text-navy underline"
                  href={detail.href}
                  style={{ color: "#00024f" }}
                >
                  {detail.value}
                </Link>
              ) : (
                detail.value
              )}
              {detail.lines?.map((line) => (
                <Fragment key={line}>
                  <br />
                  {line}
                </Fragment>
              ))}
              {detail.note && (
                <span className="mt-[2px] block text-[13px] text-[#565975]">
                  {detail.note}
                </span>
              )}
            </Text>
          </Column>
        </Row>
      ))}
    </Section>
  );
}
