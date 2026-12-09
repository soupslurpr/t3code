// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Local Arch packaging runs host tools and verifies files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { extractFile, uncache } from "@electron/asar";
import { forkBuildIdentity } from "@t3tools/shared/forkBuildIdentity";
import { assertInvariant, runCommand } from "./common.ts";

interface EmbeddedBuildInfo {
  readonly version: string;
  readonly buildVersion: string;
  readonly commitHash: string;
}

export function extractAppImage(appImagePath: string, tempRoot: string): string {
  const extractDir = NodePath.join(tempRoot, "appimage");
  NodeFS.mkdirSync(extractDir);
  runCommand(appImagePath, ["--appimage-extract"], {
    cwd: extractDir,
    quiet: true,
    discardOutput: true,
  });
  const appImageRoot = NodePath.join(extractDir, "squashfs-root");
  assertInvariant(
    NodeFS.statSync(appImageRoot).isDirectory(),
    "AppImage extraction produced no root",
  );
  return appImageRoot;
}

export function parseEmbeddedBuildInfo(
  raw: string,
  options?: { readonly allowShortCommit?: boolean },
): EmbeddedBuildInfo {
  const packageJson = JSON.parse(raw) as {
    readonly version?: unknown;
    readonly buildVersion?: unknown;
    readonly t3codeCommitHash?: unknown;
  };
  assertInvariant(
    typeof packageJson.version === "string" && packageJson.version.length > 0,
    "AppImage ASAR has no version",
  );
  assertInvariant(
    typeof packageJson.buildVersion === "string" && packageJson.buildVersion.length > 0,
    "AppImage ASAR has no build version",
  );
  const commitPattern = options?.allowShortCommit ? /^[a-f0-9]{12,40}$/u : /^[a-f0-9]{40}$/u;
  assertInvariant(
    typeof packageJson.t3codeCommitHash === "string" &&
      commitPattern.test(packageJson.t3codeCommitHash),
    options?.allowShortCommit
      ? "installed desktop commit mismatch"
      : "AppImage ASAR has no commit hash",
  );
  return {
    version: packageJson.version,
    buildVersion: packageJson.buildVersion,
    commitHash: packageJson.t3codeCommitHash,
  };
}

export function readEmbeddedBuildInfo(
  asarPath: string,
  options?: { readonly allowShortCommit?: boolean },
): EmbeddedBuildInfo {
  // Invalidate cached ASAR offsets before reading so in-place package updates see new metadata.
  uncache(asarPath);
  return parseEmbeddedBuildInfo(extractFile(asarPath, "package.json").toString("utf8"), options);
}

function verifyEmbeddedBundleStamp(
  asarPath: string,
  relativePath: string,
  version: string,
  gitCommit: string,
): void {
  let raw: string | undefined;
  try {
    raw = extractFile(asarPath, relativePath).toString("utf8");
  } catch {
    raw = undefined;
  }
  assertInvariant(raw !== undefined, `Bundled artifact is missing ${relativePath}`);
  const stamp = JSON.parse(raw) as {
    readonly version?: unknown;
    readonly commitHash?: unknown;
    readonly clean?: unknown;
  };
  assertInvariant(
    stamp.version === version && stamp.commitHash === gitCommit && stamp.clean === true,
    `Bundled ${relativePath} does not match expected clean build ${version} at ${gitCommit} (got version=${String(stamp.version)}, commitHash=${String(stamp.commitHash)}, clean=${String(stamp.clean)})`,
  );
}

export function verifyEmbeddedServerIdentity(
  appRoot: string,
  version: string,
  gitCommit: string,
): void {
  const asarPath = NodePath.join(appRoot, "resources/app.asar");
  const electronBinary = NodePath.join(appRoot, "t3code");
  const serverEntry = NodePath.join(appRoot, "resources/app.asar/apps/server/dist/bin.mjs");
  assertInvariant(
    NodeFS.statSync(electronBinary).isFile(),
    `Bundled desktop executable missing at ${electronBinary}`,
  );
  const result = runCommand(electronBinary, [serverEntry, "__ssh-fork-identity", gitCommit], {
    cwd: appRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    quiet: true,
    allowFailure: true,
  });
  const expected = `${forkBuildIdentity.repository} ${forkBuildIdentity.channel} ${version}`;
  assertInvariant(
    result.status === 0 && result.stdout.trim() === expected,
    `Bundled server JavaScript does not match expected fork build "${expected}" at ${gitCommit} (status=${result.status}, output=${JSON.stringify(result.stdout.trim())})`,
  );
  verifyEmbeddedBundleStamp(asarPath, "apps/server/dist/build-info.json", version, gitCommit);
  verifyEmbeddedBundleStamp(
    asarPath,
    "apps/desktop/dist-electron/build-info.json",
    version,
    gitCommit,
  );
  verifyEmbeddedBundleStamp(
    asarPath,
    "apps/server/dist/client/build-info.json",
    version,
    gitCommit,
  );
}

export function verifyAppImageBuild(
  appImageRoot: string,
  version: string,
  gitCommit: string,
): EmbeddedBuildInfo {
  const asarPath = NodePath.join(appImageRoot, "resources/app.asar");
  assertInvariant(NodeFS.statSync(asarPath).isFile(), "AppImage is missing resources/app.asar");
  const buildInfo = readEmbeddedBuildInfo(asarPath);
  assertInvariant(buildInfo.version === version, "AppImage version does not match desktop package");
  assertInvariant(
    buildInfo.buildVersion === version,
    "AppImage build version does not match desktop package",
  );
  assertInvariant(
    gitCommit === buildInfo.commitHash,
    "AppImage commit does not match the committed source",
  );
  verifyEmbeddedServerIdentity(appImageRoot, version, gitCommit);
  return buildInfo;
}
