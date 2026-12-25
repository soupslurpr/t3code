import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ThreadWorktreeError } from "@t3tools/contracts/threadWorktree";
import * as Schema from "effect/Schema";

export interface ThreadWorktreeSnapshot {
  readonly projectId: ProjectId;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

const isWorktreeError = Schema.is(ThreadWorktreeError);

export function sameThreadWorktreeBinding(
  expected: ThreadWorktreeSnapshot | null | undefined,
  current: ThreadWorktreeSnapshot | null | undefined,
): boolean {
  return (
    expected !== null &&
    expected !== undefined &&
    current !== null &&
    current !== undefined &&
    current.projectId === expected.projectId &&
    current.branch === expected.branch &&
    current.worktreePath === expected.worktreePath
  );
}

export function isLocalChangesWorktreeError(cause: unknown): boolean {
  return isWorktreeError(cause) && cause.reason === "local-changes";
}
