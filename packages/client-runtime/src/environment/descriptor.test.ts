import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { expect, it } from "vite-plus/test";

import { triageCommandForEnvironment } from "./descriptor.ts";

it("uses the selected machine's installation for terminal triage", () => {
  const upstream: ExecutionEnvironmentDescriptor = {
    environmentId: EnvironmentId.make("remote"),
    label: "Workstation",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    capabilities: { repositoryIdentity: true },
  };
  const fork = { ...upstream, forkBuild: { channel: "test", revision: null } };
  const command = "'/opt/test fork/t3' triage --base-dir '/srv/test home'";
  expect(triageCommandForEnvironment({ environment: fork, installedTriageCommand: command })).toBe(
    command,
  );
  expect(triageCommandForEnvironment({ environment: fork })).toBeNull();
  expect(triageCommandForEnvironment(undefined)).toBeNull();
  expect(triageCommandForEnvironment({ environment: upstream })).toBe("npx t3 triage");
});
