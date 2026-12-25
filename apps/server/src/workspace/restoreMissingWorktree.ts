import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import type { TerminalCwdNotFoundError } from "@t3tools/contracts/terminal";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { linkedAdminDir, REMOVAL_MARK, undoStoppedRemoval } from "../vcs/worktreeRemoval.ts";
import { makeReadScratchPaths } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import { withWorkspaceBindingLease, withWorkspaceLease } from "./workspaceLease.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { TerminalCwdRecovery } from "../terminal/Manager.ts";

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (typeof this.cause === "string") return this.cause;
    return `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.`;
  }
}

const PROJECT_UNAVAILABLE = "The thread project is unavailable.";

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

// A stopped turn can interrupt recovery after `git worktree add` and before the submodules are in.
// Kept in the worktree's Git admin folder: it outlasts a restart and leaves with the worktree.
const PENDING_SUBMODULES_MARK = "t3-submodules-pending";
export interface RecreatedWorktree {
  readonly project: Project;
  readonly worktreePath: string;
}

export interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

// `git worktree remove` skips pnpm junctions on Windows, leaving these behind without a checkout.
const isLeftoverWorktreeEntry = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
  entry: string,
) =>
  entry === "node_modules" || entry === ".next"
    ? fileSystem.lstat(path.join(worktreePath, entry)).pipe(
        Effect.flatMap((info) => {
          if (info.type === "Directory") return Effect.succeed(true);
          if (info.type !== "SymbolicLink") return Effect.succeed(false);
          return fileSystem.stat(path.join(worktreePath, entry)).pipe(
            Effect.map((target) => target.type === "Directory"),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(true)),
          );
        }),
      )
    : Effect.succeed(false);

// Only folders holding nothing but leftovers are cleared, never user files.
const isLeftoverWorktreeFolder = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(path.join(worktreePath, ".git")).pipe(
    Effect.flatMap((hasGit) =>
      hasGit
        ? Effect.succeed(false)
        : fileSystem.readDirectory(worktreePath).pipe(
            Effect.flatMap((entries) =>
              Effect.forEach(entries, (entry) =>
                isLeftoverWorktreeEntry(fileSystem, path, worktreePath, entry),
              ),
            ),
            Effect.map((leftovers) => leftovers.every(Boolean)),
          ),
    ),
    Effect.orElseSucceed(() => false),
  );

const isRemovedWorktree = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreePath: string,
) =>
  fileSystem.exists(worktreePath).pipe(
    Effect.orElseSucceed(() => true),
    Effect.flatMap((exists) =>
      exists ? isLeftoverWorktreeFolder(fileSystem, path, worktreePath) : Effect.succeed(true),
    ),
  );

// A checkout that is gone or holds only leftovers, which restoring would check out again.
export const makeFindRemovedWorktree = Effect.fn("makeFindRemovedWorktree")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isRemoved = (worktreePath: string) => isRemovedWorktree(fileSystem, path, worktreePath);
  return Effect.fn("findRemovedWorktree")(function* (
    thread: Pick<WorktreeThread, "worktreePath" | "branch">,
  ) {
    const { worktreePath } = thread;
    if (worktreePath === null || thread.branch === null) return Option.none<string>();
    const taskFolder = yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
    if (taskFolder === null) {
      return (yield* isRemoved(worktreePath)) && (yield* isManagedWorktreePath(worktreePath))
        ? Option.some(worktreePath)
        : Option.none<string>();
    }
    // A project folder that is not a checkout itself may hold nothing but its repositories' links.
    if (
      !taskFolder.projectIsWorktree &&
      !(yield* fileSystem.exists(taskFolder.projectPath).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return Option.some(taskFolder.projectPath);
    }
    return yield* Effect.findFirst(
      [
        ...(taskFolder.projectIsWorktree ? [taskFolder.projectPath] : []),
        ...taskFolder.repositories.map((entry) => entry.worktreePath),
      ],
      isRemoved,
    );
  });
});

export const makeRestoreMissingWorktree = Effect.fn("makeRestoreMissingWorktree")(function* (
  markSetupPending: (worktreePath: string) => Effect.Effect<void> = () => Effect.void,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const readScratchPaths = yield* makeReadScratchPaths;

  const taskFolders = Option.getOrUndefined(yield* Effect.serviceOption(TaskFolders.TaskFolders));

  const lstatIfPresent = (folder: string) =>
    fileSystem
      .lstat(folder)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));

  const isLeftoverEntry = (worktreePath: string, entry: string) =>
    isLeftoverWorktreeEntry(fileSystem, path, worktreePath, entry);

  const isLeftoverFolder = (worktreePath: string) =>
    isLeftoverWorktreeFolder(fileSystem, path, worktreePath);

  const clearLeftovers = (worktreePath: string) =>
    fileSystem
      .readDirectory(worktreePath)
      .pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries,
            (entry) => fileSystem.remove(path.join(worktreePath, entry), { recursive: true }),
            { discard: true },
          ),
        ),
      );
  // A failed hook can leave a usable checkout. Record its pending setup even if the turn stops.
  const markRetainedCheckout = (worktreePath: string) =>
    fileSystem.exists(path.join(worktreePath, ".git")).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((checkedOut) => (checkedOut ? markSetupPending(worktreePath) : Effect.void)),
      Effect.uninterruptible,
    );
  const recordPendingSubmodules = Effect.fn("restoreMissingWorktree.recordPendingSubmodules")(
    function* (worktreePath: string) {
      const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
      if (adminDir === null) return null;
      const mark = path.join(adminDir, PENDING_SUBMODULES_MARK);
      yield* fileSystem.writeFileString(mark, "");
      return mark;
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // Every turn start asks, so one listing of the small admin folder answers for both marks.
  const findInterrupted = Effect.fn("restoreMissingWorktree.findInterrupted")(
    function* (worktreePath: string) {
      const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
      if (adminDir === null) return null;
      const names = yield* fileSystem.readDirectory(adminDir);
      return {
        adminDir,
        removal: names.includes(REMOVAL_MARK),
        submodules: names.includes(PENDING_SUBMODULES_MARK),
      };
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.orElseSucceed(() => null),
  );
  const finishInterrupted = Effect.fn("restoreMissingWorktree.finishInterrupted")(
    function* (checkout: { readonly cwd: string; readonly worktreePath: string }) {
      const interrupted = yield* findInterrupted(checkout.worktreePath);
      if (interrupted?.removal)
        yield* undoStoppedRemoval(checkout.worktreePath, interrupted.adminDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      if (!interrupted?.submodules) return;
      const mark = path.join(interrupted.adminDir, PENDING_SUBMODULES_MARK);
      yield* Effect.logWarning("finishing an interrupted worktree checkout", checkout);
      yield* gitWorkflow.updateWorktreeSubmodules(checkout);
      yield* fileSystem.remove(mark, { force: true });
    },
  );

  const resolveRecreateBase = Effect.fn("restoreMissingWorktree.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    yield* gitWorkflow.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitWorkflow.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      if (yield* gitWorkflow.hasCommit({ cwd, refName })) {
        return { refName, baseRefName: refName };
      }
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  const addCheckout = Effect.fn("restoreMissingWorktree.addCheckout")(function* (
    input: { readonly cwd: string; readonly worktreePath: string; readonly branch: string },
    createWorktreeOptions: GitVcsDriver.CreateWorktreeOptions,
  ) {
    const { cwd, worktreePath, branch } = input;
    yield* gitWorkflow.pruneWorktrees({ cwd, path: worktreePath, branch });
    const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const remoteName = yield* gitWorkflow
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    // Push keeps the tracking ref current, so recovery reads it without fetching.
    const pushedRef = yield* gitWorkflow.resolvePublishedBranchRef(cwd, branch);
    if (pushedRef !== null) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: pushedRef, newRefName: branch, path: worktreePath },
        createWorktreeOptions,
      );
      return;
    }
    const base = yield* resolveRecreateBase(cwd, remoteName);
    if (base === null) {
      return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    }
    yield* gitWorkflow.createWorktree(
      {
        cwd,
        refName: base.refName,
        newRefName: branch,
        ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
        path: worktreePath,
      },
      createWorktreeOptions,
    );
  });
  const withPendingSubmodulesMark = Effect.fn("restoreMissingWorktree.withPendingSubmodulesMark")(
    function* <A, E, R>(
      worktreePath: string,
      create: (
        progress: NonNullable<GitVcsDriver.CreateWorktreeOptions["progress"]>,
      ) => Effect.Effect<A, E, R>,
    ) {
      let mark: string | null = null;
      yield* create({
        onWorktreeClaimed: (claimedPath) =>
          recordPendingSubmodules(claimedPath).pipe(
            Effect.map((pending) => {
              mark = pending;
            }),
            Effect.ignore({ log: true }),
          ),
      }).pipe(
        // A failed or stopped post-checkout hook can leave the worktree before the claim callback.
        Effect.onError(() =>
          mark !== null
            ? Effect.void
            : recordPendingSubmodules(worktreePath).pipe(Effect.ignore({ log: true })),
        ),
      );
      if (mark !== null) yield* fileSystem.remove(mark, { force: true });
    },
  );
  const recreateTaskFolderCheckout = Effect.fn("restoreMissingWorktree.recreateTaskFolderCheckout")(
    function* (input: Parameters<typeof addCheckout>[0]) {
      yield* withPendingSubmodulesMark(input.worktreePath, (progress) =>
        addCheckout(input, { progress }),
      );
    },
  );

  return Effect.fn("ThreadWorktreeService.inspect")(function* (thread: WorktreeThread) {
    const { worktreePath, branch } = thread;
    if (worktreePath === null) return { status: "local" } as const;
    const run = Effect.gen(function* () {
      if (branch === null && (yield* lstatIfPresent(worktreePath))?.type === "Directory")
        return { status: "present" } as const;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (
        project !== undefined &&
        (yield* readScratchPaths()).ownsFolder(project.workspaceRoot, worktreePath)
      ) {
        const entry = yield* lstatIfPresent(worktreePath);
        if (entry === null) {
          yield* Effect.logWarning("recreating missing scratch folder", {
            threadId: thread.id,
            folder: worktreePath,
          });
          yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
        } else if (entry.type !== "Directory") {
          return yield* Effect.fail("The thread workspace path is not a directory.");
        }
        return { status: "present" } as const;
      }
      if (branch !== null && taskFolders !== undefined) {
        // A task folder can miss one repository's worktree while the thread's own folder is there.
        const taskFolder = yield* taskFolders
          .find(worktreePath)
          .pipe(Effect.orElseSucceed(() => null));
        if (taskFolder !== null) {
          // An empty plain project folder lost only its repositories, so it counts only when gone.
          const folderRemoved = taskFolder.projectIsWorktree
            ? isRemovedWorktree(fileSystem, path, worktreePath)
            : fileSystem.exists(worktreePath).pipe(
                Effect.map((exists) => !exists),
                Effect.orElseSucceed(() => true),
              );
          const removed = yield* folderRemoved;
          let recreated = false;
          yield* taskFolders
            .restore({
              taskFolder,
              branch,
              projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
              recreate: (checkout) =>
                Effect.logWarning("recreating missing worktree", {
                  threadId: thread.id,
                  worktreePath: checkout.worktreePath,
                  branch,
                }).pipe(
                  Effect.andThen(isLeftoverFolder(checkout.worktreePath)),
                  Effect.flatMap((leftover) =>
                    leftover ? clearLeftovers(checkout.worktreePath) : Effect.void,
                  ),
                  Effect.andThen(
                    recreateTaskFolderCheckout({
                      cwd: checkout.repositoryPath,
                      worktreePath: checkout.worktreePath,
                      branch,
                    }),
                  ),
                  Effect.tap(() => Effect.sync(() => (recreated = true))),
                ),
            })
            .pipe(
              Effect.andThen(
                Effect.forEach(
                  [
                    ...(taskFolder.projectIsWorktree
                      ? [{ cwd: taskFolder.projectRoot, worktreePath: taskFolder.projectPath }]
                      : []),
                    ...taskFolder.repositories.map((repository) => ({
                      cwd: repository.repositoryPath,
                      worktreePath: repository.worktreePath,
                    })),
                  ],
                  finishInterrupted,
                  { discard: true },
                ),
              ),
              Effect.tapError(() => (removed ? markRetainedCheckout(worktreePath) : Effect.void)),
            );
          if (recreated && project !== undefined && removed && !(yield* folderRemoved)) {
            return { status: "recreated" as const, project, worktreePath };
          }
          return { status: recreated ? ("recreated" as const) : ("present" as const) };
        }
      }
      if (!project) {
        // Nothing to verify the folder against or recreate it from, so a real folder that is there runs.
        if ((yield* lstatIfPresent(worktreePath))?.type === "Directory")
          return { status: "present" } as const;
        return yield* Effect.fail(PROJECT_UNAVAILABLE);
      }
      const cwd = project.workspaceRoot;
      const exists = yield* fileSystem.exists(worktreePath);
      if (exists && branch === null) {
        if ((yield* fileSystem.stat(worktreePath)).type !== "Directory")
          return yield* Effect.fail("The thread workspace path is not a directory.");
        return { status: "present" } as const;
      }
      const occupied = () => Effect.fail("A foreign folder occupies this worktree path.");
      if (exists && (yield* fileSystem.exists(path.join(worktreePath, ".git")))) {
        if ((yield* gitWorkflow.worktreeMembership(cwd, worktreePath)) === null)
          return yield* occupied();
        const interrupted = yield* findInterrupted(worktreePath);
        if (interrupted?.removal) {
          yield* undoStoppedRemoval(worktreePath, interrupted.adminDir).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
        }
        if (!interrupted?.submodules) return { status: "present" } as const;
        yield* finishInterrupted({ cwd, worktreePath });
        return { status: "recreated", project, worktreePath } as const;
      }
      const managed = yield* isManagedWorktreePath(worktreePath);
      if (
        exists &&
        (!managed || !branch || !(yield* gitWorkflow.isPrunableWorktree(cwd, worktreePath)))
      )
        return yield* occupied();
      const hasLocalBranch =
        managed &&
        branch !== null &&
        (yield* gitWorkflow.listLocalBranchNames(cwd)).includes(branch);
      const pushedRef =
        managed && branch !== null && !hasLocalBranch
          ? yield* gitWorkflow.resolvePublishedBranchRef(cwd, branch)
          : null;
      if (!managed || branch === null || (!hasLocalBranch && pushedRef === null)) {
        if (exists) return yield* occupied();
        return { status: "detached", cwd } as const;
      }
      if (exists) {
        const entries = yield* fileSystem.readDirectory(worktreePath);
        for (const name of entries) {
          if (!(yield* isLeftoverEntry(worktreePath, name))) return yield* occupied();
        }
        for (const name of entries)
          yield* fileSystem.remove(path.join(worktreePath, name), { recursive: true });
      }
      yield* withPendingSubmodulesMark(worktreePath, (progress) =>
        gitWorkflow.createWorktree(
          hasLocalBranch
            ? { cwd, refName: branch, path: worktreePath }
            : { cwd, refName: pushedRef!, newRefName: branch, path: worktreePath },
          { recoverPrunableRegistration: true, progress },
        ),
      ).pipe(Effect.tapError(() => markRetainedCheckout(worktreePath)));
      return { status: "recreated", project, worktreePath } as const;
    });
    return yield* run.pipe(
      Effect.mapError((cause) =>
        typeof cause === "object" &&
        cause !== null &&
        "_tag" in cause &&
        (cause._tag === "WorktreeRecreateNoBaseError" ||
          cause._tag === "TaskFolderCheckoutBlockedError")
          ? (cause as WorktreeRecreateNoBaseError | TaskFolders.TaskFolderCheckoutBlockedError)
          : new WorktreeRecreateError({ worktreePath, branch: branch ?? "", cause }),
      ),
    );
  });
});

type RestoreError =
  | WorktreeRecreateError
  | WorktreeRecreateNoBaseError
  | TaskFolders.TaskFolderCheckoutBlockedError;

/** The folder and its project are both gone, so trying again cannot help. */
export const isThreadProjectUnavailable = (error: {
  readonly _tag: string;
  readonly cause?: unknown;
}) => error._tag === "WorktreeRecreateError" && error.cause === PROJECT_UNAVAILABLE;

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    /** `restore` for a caller already holding the worktree's workspace lease. */
    readonly restoreLeased: (thread: WorktreeThread) => Effect.Effect<void, RestoreError>;
    readonly withBindingLease: <A, E, R>(
      worktreePath: string,
      use: (isDirectory: boolean) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Records that a recreated checkout still needs its setup. */
    readonly markSetupPending: (worktreePath: string) => Effect.Effect<void>;
    /** A checkout this service recreated whose setup has not succeeded yet. */
    readonly pendingSetup: (
      thread: Pick<WorktreeThread, "projectId" | "worktreePath">,
    ) => Effect.Effect<RecreatedWorktree | undefined>;
    readonly setupDone: (worktreePath: string) => Effect.Effect<void, PlatformError.PlatformError>;
    /**
     * Runs `setup` only while no other setup for the checkout runs and it is still pending, so
     * threads sharing it run it once. `recreated` runs it even when the marker write failed.
     */
    readonly runSetupOnce: <A, E, R>(
      worktreePath: string,
      setup: Effect.Effect<A, E, R>,
      options: { readonly recreated: boolean },
    ) => Effect.Effect<A | undefined, E, R>;
  }
>()("t3/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

// Turn start restores under the same lease, so concurrent restores see each other's worktree.
export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    // Sends and terminals restore before dispatch, so turn start finds the checkout present and
    // runs setup from this marker. It lives on disk, is keyed by checkout and is cleared only
    // once setup succeeds, so a failed, stopped or restarted setup runs again on the next turn.
    const pendingSetupDir = path.join(stateDir, "pending-worktree-setup");
    const digest = yield* Digest.Digest;
    const pendingSetupMarker = Effect.fn("ThreadWorktreeRestore.pendingSetupMarker")(
      (worktreePath: string) =>
        digest
          .digest(Digest.sha256, new TextEncoder().encode(path.resolve(worktreePath)))
          .pipe(Effect.map((hash) => path.join(pendingSetupDir, Hex.encode(hash)))),
    );
    // The marker stays until setup succeeds, so this keeps a second thread sharing the checkout
    // from starting the same setup while the first one runs.
    const setupRunning = new Set<string>();
    const setupPendingInMemory = new Set<string>();
    const hasPendingSetup = (worktreePath: string) =>
      setupPendingInMemory.has(path.resolve(worktreePath))
        ? Effect.succeed(true)
        : pendingSetupMarker(worktreePath).pipe(
            Effect.flatMap((marker) => fileSystem.exists(marker)),
            Effect.orElseSucceed(() => false),
          );
    const markSetupPending = Effect.fn("ThreadWorktreeRestore.markSetupPending")(function* (
      worktreePath: string,
    ) {
      yield* fileSystem.makeDirectory(pendingSetupDir, { recursive: true }).pipe(
        Effect.andThen(pendingSetupMarker(worktreePath)),
        Effect.flatMap((marker) => fileSystem.writeFileString(marker, "")),
        Effect.catch((cause) => {
          setupPendingInMemory.add(path.resolve(worktreePath));
          return Effect.logWarning("failed to record pending worktree setup", {
            worktreePath,
            cause,
          });
        }),
      );
    });
    const restore = yield* makeRestoreMissingWorktree(markSetupPending);
    const restoreLeased = Effect.fn("ThreadWorktreeRestore.restoreLeased")(
      function* (thread: WorktreeThread) {
        const result = yield* restore(thread);
        if (
          result.status === "recreated" &&
          "worktreePath" in result &&
          result.worktreePath !== undefined
        )
          yield* markSetupPending(result.worktreePath);
      },
      // A cancelled request must not leave a recreated checkout without its pending setup.
      Effect.uninterruptible,
    );
    return ThreadWorktreeRestore.of({
      withBindingLease: Effect.fn("ThreadWorktreeRestore.withBindingLease")((worktreePath, use) =>
        withWorkspaceBindingLease(
          fileSystem,
          path,
          worktreePath,
          fileSystem.stat(worktreePath).pipe(
            Effect.match({
              onSuccess: (info) => info.type === "Directory",
              onFailure: () => false,
            }),
            Effect.flatMap(use),
          ),
        ),
      ),
      restore: Effect.fn("ThreadWorktreeRestore.restore")((thread: WorktreeThread) =>
        thread.worktreePath === null
          ? restoreLeased(thread)
          : withWorkspaceLease(path.resolve(thread.worktreePath), restoreLeased(thread)),
      ),
      restoreLeased,
      markSetupPending,
      pendingSetup: Effect.fn("ThreadWorktreeRestore.pendingSetup")(function* ({
        projectId,
        worktreePath,
      }: Pick<WorktreeThread, "projectId" | "worktreePath">) {
        if (worktreePath === null || setupRunning.has(path.resolve(worktreePath))) return undefined;
        if (!(yield* hasPendingSetup(worktreePath))) return undefined;
        // A failed lookup leaves the marker, so setup runs on the next turn.
        const project = yield* projects.getById(projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        return project === undefined ? undefined : { project, worktreePath };
      }),
      // A marker left behind would rerun setup on the retried start, so this fails instead.
      setupDone: Effect.fn("ThreadWorktreeRestore.setupDone")(function* (worktreePath: string) {
        const marker = yield* pendingSetupMarker(worktreePath);
        yield* fileSystem.remove(marker, { force: true }).pipe(
          // A regular file in place of the setup directory means the marker cannot exist.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.void,
          ),
        );
        setupPendingInMemory.delete(path.resolve(worktreePath));
      }),
      runSetupOnce: Effect.fn("ThreadWorktreeRestore.runSetupOnce")(function* <A, E, R>(
        worktreePath: string,
        setup: Effect.Effect<A, E, R>,
        { recreated }: { readonly recreated: boolean },
      ) {
        const key = path.resolve(worktreePath);
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => !setupRunning.has(key) && setupRunning.add(key).has(key)),
          // Another thread may have read the marker before this one's setup finished.
          (claimed): Effect.Effect<A | undefined, E, R> =>
            !claimed
              ? Effect.undefined
              : recreated
                ? setup
                : Effect.flatMap(hasPendingSetup(worktreePath), (pending) =>
                    pending ? setup : Effect.undefined,
                  ),
          (claimed) => Effect.sync(() => claimed && setupRunning.delete(key)),
        );
      }),
    });
  }),
);

// Worktree setup uses terminals, so recovery must stay outside TerminalManager.
export const makePrepareTerminalLaunch = Effect.fn(
  "restoreMissingWorktree.makePrepareTerminalLaunch",
)(function* <LookupError>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
) {
  const path = yield* Path.Path;
  const worktreeRestore = yield* ThreadWorktreeRestore;
  return Effect.fn("restoreMissingWorktree.prepareTerminalLaunch")(function* <
    Input extends {
      readonly threadId: string;
      readonly cwd?: string | undefined;
      readonly worktreePath?: string | null | undefined;
    },
  >(input: Input) {
    const thread = yield* getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.orElseSucceed(() => null),
    );
    const worktreePath = thread?.worktreePath ?? null;
    if (
      thread === null ||
      worktreePath === null ||
      !isWithinRoot(path, path.resolve(input.cwd ?? worktreePath), worktreePath)
    ) {
      return { input, recover: TerminalCwdRecovery.defaultValue() };
    }
    const recover = (error: TerminalCwdNotFoundError) =>
      worktreeRestore.restoreLeased(thread).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to recreate missing worktree", {
            threadId: thread.id,
            worktreePath,
            cause,
          }).pipe(Effect.andThen(Effect.fail(error))),
        ),
      );
    // The lease must cover the worktree root, even when the terminal opens in a subdirectory.
    return { input: { ...input, worktreePath }, recover };
  });
});
