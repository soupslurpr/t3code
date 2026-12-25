// oxlint-disable effecttsgo/global-fetch -- Native async stream lifecycle, called through the Effect execution boundary.
/** Streams workspace transfers under the native desktop execution grant. */
// oxlint-disable effecttsgo/node-builtin-import -- Native filesystem and HTTP boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import {
  DESKTOP_TRANSFER_MANIFEST_HEADER,
  DESKTOP_TRANSFER_ROUTE_PREFIX,
  type UserDesktopTransferRequest,
  type UserDesktopTransferResult,
} from "@t3tools/contracts/desktopTransfer";
import { extractAgentDesktopBundle, packAgentDesktopBundle } from "@t3tools/shared/desktopTransfer";
import {
  isDesktopTransferCancellation,
  pruneDesktopTransferStaging,
  desktopTransferArchiveChunks,
  desktopTransferResponseChunks,
  receiveDesktopTransferArchive,
} from "@t3tools/shared/desktopTransfer";

import { DesktopExecutionError, type ProcessOwner } from "./DesktopExecutionError.ts";

const requireNative = NodeModule.createRequire(import.meta.url);
const loadKoffi = async () => requireNative("koffi") as typeof import("koffi").default;

type RunRequest = Extract<UserDesktopTransferRequest, { operation: "run" }>;
interface RunningTransfer {
  readonly owner: ProcessOwner;
  readonly grantId: string;
  readonly abort: AbortController;
  readonly result: Promise<UserDesktopTransferResult>;
}

/** Owns only active native transfers; terminal history belongs to the environment server. */
export class DesktopTransferManager {
  private readonly active = new Map<string, RunningTransfer>();

  private readonly options: { directory: string; homeDirectory: string; now: () => number };
  constructor(options: { directory: string; homeDirectory: string; now: () => number }) {
    this.options = options;
  }

  run(
    owner: ProcessOwner,
    grantId: string,
    input: RunRequest,
    beforePublish: () => Promise<void>,
    callerSignal: AbortSignal,
  ): Promise<UserDesktopTransferResult> {
    if (this.active.has(input.transferId))
      return Promise.reject(
        new DesktopExecutionError({
          code: "transfer-in-progress",
          message: "This transfer is already running.",
        }),
      );
    if (this.active.size >= 8)
      return Promise.reject(
        new DesktopExecutionError({
          code: "resource-exhausted",
          message: "This desktop already has eight active transfers.",
        }),
      );
    const abort = new AbortController();
    const signal = AbortSignal.any([
      callerSignal,
      abort.signal,
      AbortSignal.timeout(input.timeoutMs),
    ]);
    const result = this.copy(input, signal, beforePublish).finally(() =>
      this.active.delete(input.transferId),
    );
    this.active.set(input.transferId, { owner, grantId, abort, result });
    return result;
  }

  list(environmentId?: string) {
    return [...this.active.entries()]
      .filter(
        ([, entry]) => environmentId === undefined || entry.owner.environmentId === environmentId,
      )
      .map(([transferId, entry]) => ({
        transferId,
        grantId: entry.grantId,
        environmentId: entry.owner.environmentId,
        threadId: entry.owner.threadId,
      }));
  }

  async cancel(owner: ProcessOwner, transferId: string): Promise<UserDesktopTransferResult> {
    const transfer = this.active.get(transferId);
    if (transfer === undefined) return { transferId, cancelled: false };
    if (
      owner.environmentId !== transfer.owner.environmentId ||
      owner.threadId !== transfer.owner.threadId
    )
      throw new DesktopExecutionError({
        code: "permission-denied",
        message: "This transfer belongs to another thread.",
      });
    transfer.abort.abort();
    return await transfer.result.catch((cause: unknown) => {
      if (isDesktopTransferCancellation(cause, transfer.abort.signal.reason))
        return { transferId, cancelled: true };
      throw cause;
    });
  }

  async revoke(grantIds?: ReadonlySet<string>): Promise<void> {
    const transfers = [...this.active.values()].filter(
      (transfer) => grantIds === undefined || grantIds.has(transfer.grantId),
    );
    for (const transfer of transfers) transfer.abort.abort();
    await Promise.allSettled(transfers.map((transfer) => transfer.result));
  }

  private async copy(
    input: RunRequest,
    signal: AbortSignal,
    beforePublish: () => Promise<void>,
  ): Promise<UserDesktopTransferResult> {
    const url = new URL(input.url);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== `${DESKTOP_TRANSFER_ROUTE_PREFIX}/${input.transferId}`
    )
      throw new DesktopExecutionError({
        code: "invalid-destination",
        message: "Invalid environment transfer URL.",
      });
    const windows = NodePath.sep === "\\";
    const homeBase = windows
      ? this.options.homeDirectory.replace(/[\\/]+$/, "")
      : this.options.homeDirectory.replace(/\/+$/, "") || "/";
    const homeDrive = windows
      ? NodePath.parse(this.options.homeDirectory).root.replace(/[\\/]+$/, "")
      : "";
    const windowsRootRelative =
      windows && /^[\\/](?![\\/])/.test(input.desktopPath) && homeDrive.length > 0;
    const windowsDriveRelative = windows && /^[A-Za-z]:(?![\\/])/.test(input.desktopPath);
    const sameHomeDrive =
      windowsDriveRelative &&
      input.desktopPath.slice(0, 2).toLowerCase() === homeDrive.toLowerCase();
    const driveRelativeBase = windowsDriveRelative
      ? sameHomeDrive
        ? homeBase
        : NodePath.resolve(this.options.homeDirectory, input.desktopPath.slice(0, 2)).replace(
            /[\\/]+$/,
            "",
          )
      : "";
    const rawDesktopPath =
      input.desktopPath === "~"
        ? this.options.homeDirectory
        : input.desktopPath.startsWith("~/") || (windows && input.desktopPath.startsWith("~\\"))
          ? `${homeBase === "/" ? "" : homeBase}${NodePath.sep}${input.desktopPath
              .slice(2)
              .replace(windows ? /^[\\/]+/ : /^\/+/, "")}`
          : windowsRootRelative
            ? `${homeDrive}${input.desktopPath}`
            : windowsDriveRelative
              ? `${driveRelativeBase}${NodePath.sep}${input.desktopPath.slice(2)}`
              : NodePath.isAbsolute(input.desktopPath)
                ? input.desktopPath
                : `${homeBase === "/" ? "" : homeBase}${NodePath.sep}${input.desktopPath}`;
    const trailingSep = windows
      ? /[\\/]+$/.test(input.desktopPath)
      : /\/+$/.test(input.desktopPath);
    const segmentSource = windowsDriveRelative ? input.desktopPath.slice(2) : input.desktopPath;
    const rawSegments = (
      windows ? segmentSource.split(/[\\/]+/) : segmentSource.split(/\/+/)
    ).filter(Boolean);
    const lastSegment = rawSegments[rawSegments.length - 1];
    if (
      input.direction === "to-desktop" &&
      (input.desktopPath === "~" ||
        trailingSep ||
        lastSegment === undefined ||
        lastSegment === "." ||
        lastSegment === "..")
    )
      throw new DesktopExecutionError({
        code: "invalid-destination",
        message: "Destination paths must name a target entry directly.",
      });
    const desktopPath = rawDesktopPath;
    if (
      input.direction === "to-desktop" &&
      NodePath.resolve(desktopPath) === NodePath.parse(NodePath.resolve(desktopPath)).root
    )
      throw new DesktopExecutionError({
        code: "invalid-destination",
        message: "The destination cannot be a filesystem root.",
      });
    signal.throwIfAborted();
    await NodeFSP.mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    await pruneDesktopTransferStaging(this.options.directory, "transfer-", this.options.now());
    const temporary = await NodeFSP.mkdtemp(NodePath.join(this.options.directory, "transfer-"));
    const archivePath = NodePath.join(temporary, "archive.bundle");
    try {
      const headers = { authorization: `Bearer ${input.token}` };
      if (input.direction === "to-desktop") {
        if (input.manifest === undefined)
          throw new DesktopExecutionError({
            code: "integrity-failed",
            message: "Missing transfer manifest.",
          });
        const response = await fetch(url, { headers, signal, redirect: "error" });
        if (!response.ok || response.body === null) {
          await response.body?.cancel();
          throw new DesktopExecutionError({
            code: "transport-failed",
            message: `Environment download failed (${response.status}).`,
          });
        }
        await receiveDesktopTransferArchive({
          archivePath,
          manifest: input.manifest,
          body: desktopTransferResponseChunks(response.body),
          signal,
        });
        await extractAgentDesktopBundle({
          beforePublish,
          archivePath,
          destinationPath: desktopPath,
          compression: input.manifest.compression,
          collision: input.collision,
          signal,
          loadKoffi,
        });
        return { transferId: input.transferId, cancelled: false, manifest: input.manifest };
      }
      const manifest = await packAgentDesktopBundle({
        sourcePath: desktopPath,
        outputPath: archivePath,
        compression: input.compression,
        signal,
      });
      await beforePublish();
      // Node Fetch supports a streaming async iterable with duplex: half.
      const request = {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/octet-stream",
          "content-length": String(manifest.wireBytes),
          [DESKTOP_TRANSFER_MANIFEST_HEADER]: JSON.stringify(manifest),
        },
        body: desktopTransferArchiveChunks({ archivePath, signal }) as unknown as BodyInit,
        duplex: "half",
        signal,
        redirect: "error" as const,
      };
      const response = await fetch(url, request);
      await response.body?.cancel();
      if (!response.ok)
        throw new DesktopExecutionError({
          code: "transport-failed",
          message: `Environment upload failed (${response.status}).`,
        });
      return { transferId: input.transferId, cancelled: false, manifest };
    } finally {
      await NodeFSP.rm(temporary, { recursive: true, force: true }).catch((cause: unknown) => {
        // Archive cleanup cannot reverse or replace the publication receipt.
        Effect.runSync(
          Effect.logWarning(
            `Desktop transfer staging retained at ${temporary}: ${cause instanceof Error ? cause.message : String(cause)}`.slice(
              0,
              1024,
            ),
          ),
        );
      });
    }
  }
}
