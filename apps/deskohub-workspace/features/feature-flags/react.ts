"use client";

import { createPostHogReactFeatureFlags } from "@deskohub/analytics-posthog/feature-flags/react";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";

export const { applyFeatureFlagOverrides, useFeatureFlagEnabled } =
  createPostHogReactFeatureFlags(postHogFeatureFlags);
