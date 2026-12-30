import { describe, expect, test } from "bun:test";
import {
  productionConfig,
  sandboxConfig,
} from "../config/stack-config.test-utils";
import {
  alertPolicyDeclarations,
  dotyposRequestMetricProps,
  dotyposRequestVolumeAlertProps,
  mobileUpdatesPublisherGrant,
  mobileUpdatesPublisherReadGrant,
} from "./platform-declarations";
import { workloadServiceIds } from "./workload-names";

describe("mobile updates publisher", () => {
  test("may create and read objects on the mobile updates bucket only", () => {
    for (const config of [sandboxConfig, productionConfig]) {
      const grants = [
        mobileUpdatesPublisherGrant(config),
        mobileUpdatesPublisherReadGrant(config),
      ];
      expect(grants.map(({ id }) => id)).toEqual([
        "MobileUpdatesPublisher",
        "MobileUpdatesPublisherRead",
      ]);
      for (const { props } of grants) {
        expect(props.kind).toBe("storage.bucket");
        expect(props.name).toBe(config.mobileUpdatesBucket);
        expect(props.member).toBe(
          `serviceAccount:${config.serviceAccounts.mobileUpdatesPublisher}`
        );
      }
      expect(grants.map(({ props }) => props.role)).toEqual([
        "roles/storage.objectCreator",
        "roles/storage.legacyObjectReader",
      ]);
    }
  });

  test("never receives a role that can delete or replace objects", () => {
    const roles = [
      mobileUpdatesPublisherGrant(sandboxConfig),
      mobileUpdatesPublisherReadGrant(sandboxConfig),
    ].map(({ props }) => props.role);
    for (const role of roles) {
      expect(role).not.toMatch(
        /^roles\/storage\.(?:admin|objectAdmin|objectUser|legacyBucketOwner|legacyBucketWriter|legacyObjectOwner)$/
      );
    }
  });
});

describe("Dotypos request volume and rate-limit alerting", () => {
  test("counts Dotypos requests across every Cloud Run workload and alerts below 150 per 30 minutes", () => {
    for (const config of [sandboxConfig, productionConfig]) {
      const metric = dotyposRequestMetricProps(config);
      expect(metric.metricId).toBe("workspace_dotypos_requests");
      expect(metric.filter).toContain(
        'jsonPayload.event = "dotypos_http_request"'
      );
      expect(metric.filter).toContain(
        `resource.labels.location = "${config.region}"`
      );
      for (const serviceId of Object.values(workloadServiceIds)) {
        expect(metric.filter).toContain(
          `resource.labels.service_name = "${serviceId}"`
        );
      }

      const alert = dotyposRequestVolumeAlertProps(config, metric.metricId);
      expect(alert.severity).toBe("WARNING");
      expect(alert.notificationChannels).toEqual([
        ...config.alertNotificationChannels,
      ]);
      const condition = alert.conditions?.[0]?.conditionThreshold;
      expect(condition).toBeDefined();
      expect(condition?.filter).toContain(
        `metric.type = "logging.googleapis.com/user/${metric.metricId}"`
      );
      expect(condition?.aggregations).toEqual([
        {
          alignmentPeriod: "1800s",
          perSeriesAligner: "ALIGN_SUM",
          crossSeriesReducer: "REDUCE_SUM",
        },
      ]);
      expect(condition?.comparison).toBe("COMPARISON_GT");
      expect(condition?.thresholdValue).toBeGreaterThan(0);
      expect(condition?.thresholdValue).toBeLessThan(149);
    }
  });

  test("alerts when Dotypos returns 429 Too Many Requests on any Cloud Run workload", () => {
    for (const config of [sandboxConfig, productionConfig]) {
      const policy = alertPolicyDeclarations(config).find(
        ({ id }) => id === "DotyposRateLimitedAlert"
      );
      expect(policy).toBeDefined();
      expect(policy?.props.severity).toBe("ERROR");
      const filter = policy?.props.conditions?.[0]?.conditionMatchedLog?.filter;
      expect(filter).toContain('jsonPayload.event = "dotypos_http_request"');
      expect(filter).toContain(
        'jsonPayload.annotations.dotyposOutcome = "rate_limited"'
      );
      for (const serviceId of Object.values(workloadServiceIds)) {
        expect(filter).toContain(
          `resource.labels.service_name = "${serviceId}"`
        );
      }
    }
  });
});
