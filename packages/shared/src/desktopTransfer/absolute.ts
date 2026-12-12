// oxlint-disable effecttsgo/node-builtin-import -- The broker has already admitted this absolute path.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { DesktopTransferError } from "./errors.ts";
import { bindWorkspaceTransfer } from "./workspace.ts";
import type { Koffi } from "./native.ts";
import { AgentDesktopBundleError } from "./format.ts";

const requireNative = NodeModule.createRequire(import.meta.url);
export const loadTransferKoffi = async (): Promise<Koffi> => requireNative("koffi") as Koffi;

const splitPathSegments = (value: string) =>
  (NodeProcess.platform === "win32" ? value.split(/[\\/]+/) : value.split(/\/+/)).filter(Boolean);

/** Resolves an absolute path in filesystem order so `symlink/..` matches OS traversal instead of lexical `path.resolve`. */
async function resolveAbsoluteTransferPath(rawPath: string, source: boolean): Promise<string> {
  const invalid = (message: string) =>
    new DesktopTransferError({ code: source ? "invalid-source" : "invalid-destination", message });
  const parsed = NodePath.parse(rawPath);
  let current = parsed.root;
  const remainder = rawPath.slice(parsed.root.length);
  const trailingSlash =
    NodeProcess.platform === "win32" ? /[\\/]+$/.test(remainder) : /\/+$/.test(remainder);
  const pending = splitPathSegments(remainder).reverse();
  if (!source && (trailingSlash || pending[0] === "." || pending[0] === "..")) {
    throw invalid(
      "Destination paths must not end with a directory separator. Name the target entry directly.",
    );
  }
  if (trailingSlash && pending.length > 0) pending.unshift(".");
  let missingPrefix = false;
  let symlinks = 0;
  let symlinkTargetRemaining = 0;

  const verifyTraversableDirectory = async (dir: string) => {
    const probe = dir.endsWith(NodePath.sep) ? `${dir}.` : `${dir}${NodePath.sep}.`;
    const stat = await NodeFSP.stat(probe);
    if (!stat.isDirectory()) {
      throw invalid("A non-directory cannot be traversed as a directory.");
    }
  };

  while (pending.length > 0) {
    const segment = pending.pop()!;
    const inSymlinkTarget = symlinkTargetRemaining > 0;
    if (inSymlinkTarget) symlinkTargetRemaining -= 1;
    if (segment === ".") {
      if (!missingPrefix) await verifyTraversableDirectory(current);
      continue;
    }
    if (segment === "..") {
      if (missingPrefix) {
        throw invalid("Cannot traverse '..' through a path segment that does not exist.");
      }
      await verifyTraversableDirectory(current);
      current = NodePath.dirname(current);
      continue;
    }
    const next = NodePath.join(current, segment);
    if (missingPrefix) {
      current = next;
      continue;
    }
    const isLast = pending.length === 0;
    let entry;
    try {
      entry = await NodeFSP.lstat(next);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
        if (source || inSymlinkTarget) throw cause;
        missingPrefix = true;
        current = next;
        continue;
      }
      throw cause;
    }
    if (entry.isSymbolicLink()) {
      if (isLast) {
        current = next;
        continue;
      }
      symlinks += 1;
      if (symlinks > 40) {
        throw invalid("Transfer path has too many symbolic links.");
      }
      const target = await NodeFSP.readlink(next);
      if (NodePath.isAbsolute(target)) {
        const targetRoot = NodePath.parse(target).root;
        current =
          NodeProcess.platform === "win32" && (targetRoot === "\\" || targetRoot === "/")
            ? NodePath.parse(current).root
            : targetRoot;
        const targetSegments = splitPathSegments(target.slice(targetRoot.length));
        pending.push(...targetSegments.reverse());
        symlinkTargetRemaining += targetSegments.length;
      } else {
        const targetSegments = splitPathSegments(target);
        pending.push(...targetSegments.reverse());
        symlinkTargetRemaining += targetSegments.length;
      }
      continue;
    }
    if (!isLast && !entry.isDirectory()) {
      throw invalid("A non-directory cannot be traversed as a directory.");
    }
    current = next;
  }
  return current;
}

export async function existingAncestor(path: string) {
  let root = path;
  for (;;) {
    try {
      await NodeFSP.lstat(root);
      return root;
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
      const parent = NodePath.dirname(root);
      if (root === parent) throw cause;
      root = parent;
    }
  }
}

export async function bindAbsoluteTransfer(
  path: string,
  source: boolean,
  loadKoffi = loadTransferKoffi,
  options?: Parameters<typeof bindWorkspaceTransfer>[4],
) {
  if (path.includes("\0") || !NodePath.isAbsolute(path))
    throw new DesktopTransferError({
      code: source ? "invalid-source" : "invalid-destination",
      message: "Absolute transfer paths must be valid absolute paths.",
    });
  const named = await resolveAbsoluteTransferPath(path, source);
  const parent = NodePath.dirname(named);
  if (!source && named === parent)
    throw new DesktopTransferError({
      code: "invalid-destination",
      message: "Choose a child path as the destination.",
    });
  if (source) {
    const stats = await NodeFSP.lstat(named);
    if (!stats.isFile() && !stats.isDirectory())
      throw new AgentDesktopBundleError({
        code: stats.isSymbolicLink() ? "invalid-entry" : "unsupported-entry",
        message: "A bundle source must be a regular file or directory.",
        entryPath: ".",
      });
  }
  const root = source ? parent : await existingAncestor(parent);
  return bindWorkspaceTransfer(
    root,
    NodePath.relative(root, named) || ".",
    source,
    loadKoffi,
    options,
  );
}
