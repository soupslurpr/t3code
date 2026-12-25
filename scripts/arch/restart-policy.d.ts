import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";

export interface RestartPolicy {
  defaults: ServerSettings;
  withDefaults: (raw: unknown) => unknown;
  effective: (settings: ServerSettings) => ServerSettings;
}

export function restartPolicy(document: ManagedPolicyDocument | undefined): RestartPolicy;
