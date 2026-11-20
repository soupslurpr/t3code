import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  AuthSourceControlWriteScope,
  WS_METHODS,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
  type VcsStatusSubscriptionInput,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createGitEnvironmentAtoms } from "./git.ts";

import {
  createVcsEnvironmentAtoms,
  makeCachedVcsRefsChanges,
  resolveQuickAction,
  vcsRefPageInput,
} from "./vcs.ts";
import { invalidateVcsRefs, vcsRefsCacheStateAtom } from "./vcsRefInvalidation.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_CONNECTION_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

const CACHED_REFS: VcsListRefsResult = {
  refs: [
    {
      name: "main",
      current: true,
      isDefault: true,
      worktreePath: "/repo",
    },
  ],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 1,
};

const LIVE_REFS: VcsListRefsResult = {
  ...CACHED_REFS,
  refs: [
    {
      name: "release",
      current: true,
      isDefault: true,
      worktreePath: "/repo",
    },
  ],
};

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

function cacheWithRefs(
  refs: Option.Option<VcsListRefsResult>,
  overrides: Partial<Persistence.EnvironmentCacheStore["Service"]> = {},
) {
  return Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeed(refs),
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
    ...overrides,
  });
}

describe("branch subscriptions", () => {
  it.effect.each([true, false])(
    "shares and releases branch streams across session replacement (capability %s)",
    (supported) =>
      Effect.gen(function* () {
        const released = yield* Queue.unbounded<string>();
        let subscriptions = 0;
        const clientFor = (refName: string, branchSupported: boolean) =>
          ({
            [branchSupported ? WS_METHODS.subscribeVcsBranch : WS_METHODS.subscribeVcsStatus]:
              () => {
                subscriptions += 1;
                return Stream.concat(
                  Stream.make(
                    branchSupported
                      ? { refName, isRepo: true }
                      : { _tag: "snapshot", local: status({ refName }), remote: null },
                  ),
                  Stream.never,
                ).pipe(Stream.ensuring(Queue.offer(released, refName)));
              },
          }) as unknown as WsRpcProtocolClient;
        const branchSession = (refName: string, branchSupported: boolean): RpcSession => ({
          ...session(clientFor(refName, branchSupported)),
          initialConfig: Effect.succeed({
            environment: { capabilities: branchSupported ? { vcsBranchStatus: true } : {} },
          } as ServerConfig),
        });
        const activeSession = yield* SubscriptionRef.make(
          Option.some(branchSession("main", supported)),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: activeSession,
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream: (_environmentId, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        );
        const atoms = createVcsEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
          Effect.sync(() => value.dispose()),
        );
        const target = { environmentId: TARGET.environmentId, input: { cwd: "/repo" } };
        const first = yield* Stream.toPull(
          AtomRegistry.toStreamResult(registry, atoms.branch(target)),
        );
        expect(yield* first).toEqual([{ refName: "main", isRepo: true }]);
        const second = yield* Stream.toPull(
          AtomRegistry.toStreamResult(registry, atoms.branch(target)),
        );
        expect(yield* second).toEqual([{ refName: "main", isRepo: true }]);
        expect(subscriptions).toBe(1);
        yield* SubscriptionRef.set(
          activeSession,
          Option.some(branchSession("external", !supported)),
        );
        expect(yield* Queue.take(released)).toBe("main");
        expect(yield* first).toEqual([{ refName: "external", isRepo: true }]);
        expect(yield* second).toEqual([{ refName: "external", isRepo: true }]);
        registry.dispose();
        expect(yield* Queue.take(released)).toBe("external");
      }),
  );
});

describe("status subscriptions", () => {
  it.effect("reload ref lists when the server's ref revision moves", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<unknown>();
      const client = {
        [WS_METHODS.subscribeVcsStatus]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const atoms = createVcsEnvironmentAtoms(
        Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ),
      );
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      const statuses = yield* Stream.toPull(
        AtomRegistry.toStreamResult(
          registry,
          atoms.status({ environmentId: TARGET.environmentId, input: { cwd: "/repo" } }),
        ),
      );
      const { refsRevision: _, ...local } = status();
      const remote = (refsRevision: number | undefined, behindCount = 0) => ({
        _tag: "remoteUpdated",
        remote: {
          hasUpstream: true,
          aheadCount: 0,
          behindCount,
          pr: null,
          ...(refsRevision === undefined ? {} : { refsRevision }),
        },
      });
      const revisionAfter = Effect.fn(function* (event: unknown) {
        yield* Queue.offer(events, event);
        yield* statuses;
        return registry.get(vcsRefsCacheStateAtom(TARGET)).revision;
      });

      expect(
        yield* revisionAfter({ _tag: "snapshot", local, remote: remote(undefined).remote }),
      ).toBe(0);
      expect(yield* revisionAfter(remote(1, 1))).toBe(1);
      expect(yield* revisionAfter(remote(1, 2))).toBe(1);
      expect(yield* revisionAfter(remote(2, 2))).toBe(2);
    }),
  );

  it.effect("defaults omitWorkingTreeFiles to true and allows opting out", () =>
    Effect.gen(function* () {
      const inputs: VcsStatusSubscriptionInput[] = [];
      const client = {
        [WS_METHODS.subscribeVcsStatus]: (input: VcsStatusSubscriptionInput) => {
          inputs.push(input);
          const local = status({
            workingTree: input.omitWorkingTreeFiles
              ? { files: [], filesOmitted: true, fileCount: 1, insertions: 1, deletions: 0 }
              : {
                  files: [{ path: "a.ts", insertions: 1, deletions: 0 }],
                  insertions: 1,
                  deletions: 0,
                },
          });
          return Stream.concat(
            Stream.make({ _tag: "snapshot" as const, local, remote: null }),
            Stream.never,
          );
        },
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const atoms = createVcsEnvironmentAtoms(
        Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ),
      );
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );

      const summaryAtom = atoms.status({
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });
      const fullAtom = atoms.status({
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo", omitWorkingTreeFiles: false },
      });
      const waitForStatus = (
        atom: typeof summaryAtom,
        predicate: (value: VcsStatusResult) => boolean,
      ) =>
        Effect.callback<VcsStatusResult>((resume) => {
          const current = registry.get(atom);
          if (AsyncResult.isSuccess(current) && predicate(current.value)) {
            return resume(Effect.succeed(current.value));
          }
          const cancel = registry.subscribe(atom, (result) => {
            if (AsyncResult.isSuccess(result) && predicate(result.value)) {
              cancel();
              resume(Effect.succeed(result.value));
            }
          });
          return Effect.sync(cancel);
        });

      const unmountSummary = registry.mount(summaryAtom);
      yield* Effect.addFinalizer(() => Effect.sync(unmountSummary));
      expect(
        (yield* waitForStatus(summaryAtom, (value) => value.workingTree.filesOmitted === true))
          .workingTree.filesOmitted,
      ).toBe(true);

      const unmountFull = registry.mount(fullAtom);
      yield* Effect.addFinalizer(() => Effect.sync(unmountFull));
      expect(
        (yield* waitForStatus(fullAtom, (value) => value.workingTree.filesOmitted !== true))
          .workingTree.files,
      ).toEqual([{ path: "a.ts", insertions: 1, deletions: 0 }]);

      expect(inputs).toEqual([
        { cwd: "/repo", omitWorkingTreeFiles: true },
        { cwd: "/repo", omitWorkingTreeFiles: false },
      ]);
    }),
  );
});

describe("cached VCS refs", () => {
  it.effect("bypasses the server ref snapshot when a mounted list is invalidated", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<VcsListRefsInput>();
      const client = {
        [WS_METHODS.vcsListRefs]: (input: VcsListRefsInput) =>
          Effect.sync(() => {
            Queue.offerUnsafe(requests, input);
            return LIVE_REFS;
          }),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        followStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
        ),
      );
      const atoms = createVcsEnvironmentAtoms(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          registry.mount(
            atoms.listRefs({
              environmentId: TARGET.environmentId,
              input: { cwd: "/repo", limit: 100 },
            }),
          ),
        ),
        (unmount) => Effect.sync(unmount),
      );

      expect(yield* Queue.take(requests)).toEqual({ cwd: "/repo", limit: 100 });

      invalidateVcsRefs(registry, TARGET);

      expect(yield* Queue.take(requests)).toEqual({ cwd: "/repo", limit: 100, refresh: true });

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          registry.mount(
            atoms.listRefs({
              environmentId: TARGET.environmentId,
              input: { cwd: "/other-repo", limit: 100 },
            }),
          ),
        ),
        (unmount) => Effect.sync(unmount),
      );
      expect(yield* Queue.take(requests)).toEqual({
        cwd: "/other-repo",
        limit: 100,
        refresh: true,
      });

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          registry.mount(
            atoms.listRefs({
              environmentId: TARGET.environmentId,
              input: { cwd: "/other-repo", query: "release", limit: 100 },
            }),
          ),
        ),
        (unmount) => Effect.sync(unmount),
      );
      expect(yield* Queue.take(requests)).toEqual({
        cwd: "/other-repo",
        query: "release",
        limit: 100,
      });
    }),
  );

  it.effect("coalesces pending checkout refreshes and preserves the latest localOnly option", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: Array<{ readonly cwd: string; readonly localOnly?: boolean }> = [];
      const client = {
        [WS_METHODS.vcsRefreshStatus]: (input: {
          readonly cwd: string;
          readonly localOnly?: boolean;
        }) =>
          Effect.gen(function* () {
            calls.push(input);
            if (calls.length === 1) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return { refsDigest: null };
          }),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
            run,
            entries: yield* SubscriptionRef.make<
              ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
            >(new Map()),
            networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
          }),
          Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
        ),
      );
      const atoms = createVcsEnvironmentAtoms(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const start = (input: { readonly cwd: string; readonly localOnly?: boolean }) =>
        Effect.forkChild(
          Effect.exit(
            atoms.refreshStatus.run(registry, {
              environmentId: TARGET.environmentId,
              input,
            }),
          ),
          { startImmediately: true },
        );
      const first = yield* start({ cwd: "/repo" });
      yield* Deferred.await(entered);
      const second = yield* start({ cwd: "/repo" });
      const latest = yield* start({ cwd: "/repo", localOnly: true });
      yield* Deferred.succeed(release, undefined);
      const results = yield* Effect.all([
        Fiber.join(first),
        Fiber.join(second),
        Fiber.join(latest),
      ]);
      expect(results.every(Exit.isSuccess)).toBe(true);
      expect(calls).toEqual([{ cwd: "/repo" }, { cwd: "/repo", localOnly: true }]);
    }),
  );
  it.effect("invalidates persisted refs when ref-affecting commands settle", () =>
    Effect.gen(function* () {
      const refsDigest = yield* Ref.make("refs-a");
      const expectedError = new EnvironmentRpcUnavailableError({
        environmentId: TARGET.environmentId,
        message: "pull failed after fetching refs",
      });
      let pickerRefreshFails = false;
      const client = {
        [WS_METHODS.vcsPull]: () => Effect.fail(expectedError),
        [WS_METHODS.vcsRefreshStatus]: (input: { localOnly?: boolean }) =>
          input.localOnly && pickerRefreshFails
            ? Effect.fail(expectedError)
            : Ref.get(refsDigest).pipe(Effect.map((digest) => ({ refsDigest: digest }))),
        [WS_METHODS.gitPreparePullRequestThread]: () =>
          Effect.succeed({ branch: "feature/pr", worktreePath: null }),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const clears = yield* Ref.make(0);
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            cacheWithRefs(Option.none(), {
              clearVcsRefs: () => Ref.update(clears, (count) => count + 1),
            }),
          ),
        ),
      );
      const atoms = createVcsEnvironmentAtoms(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );

      const result = yield* Effect.exit(
        atoms.pull.run(registry, {
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo" },
        }),
      );

      expect(Exit.isFailure(result)).toBe(true);
      expect(yield* Ref.get(clears)).toBe(1);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(1);

      const refreshResult = yield* Effect.exit(
        atoms.refreshStatus.run(registry, {
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo" },
        }),
      );

      expect(Exit.isSuccess(refreshResult)).toBe(true);
      expect(yield* Ref.get(clears)).toBe(2);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(2);

      const refreshStatus = atoms.refreshStatus.run(registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });
      yield* refreshStatus;
      expect(yield* Ref.get(clears)).toBe(2);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(2);

      yield* Ref.set(refsDigest, "refs-b");
      yield* refreshStatus;
      expect(yield* Ref.get(clears)).toBe(3);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(3);

      yield* atoms.refreshLocalStatusForPicker.run(registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });
      expect(yield* Ref.get(clears)).toBe(3);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(3);

      pickerRefreshFails = true;
      const pickerRefreshResult = yield* Effect.exit(
        atoms.refreshLocalStatusForPicker.run(registry, {
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo" },
        }),
      );
      pickerRefreshFails = false;
      expect(Exit.isFailure(pickerRefreshResult)).toBe(true);
      expect(yield* Ref.get(clears)).toBe(3);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(3);

      const prepareResult = yield* Effect.exit(
        createGitEnvironmentAtoms(runtime).preparePullRequestThread.run(registry, {
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo", reference: "42", mode: "local" },
        }),
      );

      expect(Exit.isSuccess(prepareResult)).toBe(true);
      expect(yield* Ref.get(clears)).toBe(4);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(4);

      yield* refreshStatus;
      expect(yield* Ref.get(clears)).toBe(5);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(5);

      yield* refreshStatus;
      expect(yield* Ref.get(clears)).toBe(5);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(5);

      yield* Effect.exit(
        atoms.pull.run(registry, {
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo-worktree" },
        }),
      );
      yield* refreshStatus;
      expect(yield* Ref.get(clears)).toBe(7);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(7);
    }),
  );

  it.effect("cancels an in-flight refresh and restarts when the RPC session changes", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      const interruptions = yield* Ref.make(0);
      const client = {
        [WS_METHODS.vcsListRefs]: () =>
          Ref.updateAndGet(calls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() =>
                      Ref.update(interruptions, (interruptions) => interruptions + 1).pipe(
                        Effect.andThen(Deferred.succeed(interrupted, undefined)),
                      ),
                    ),
                  )
                : Effect.succeed(LIVE_REFS),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const liveSession = yield* SubscriptionRef.make(Option.some(session(client)));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: liveSession,
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

      const fiber = yield* Stream.unwrap(
        makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
        ),
      ).pipe(Stream.runHead, Effect.forkChild);

      yield* Deferred.await(started);
      yield* SubscriptionRef.set(liveSession, Option.none());
      yield* Deferred.await(interrupted);
      expect(yield* Ref.get(interruptions)).toBe(1);

      yield* SubscriptionRef.set(liveSession, Option.some(session(client)));
      expect(Option.getOrThrow(yield* Fiber.join(fiber))).toEqual(LIVE_REFS);
      expect(yield* Ref.get(calls)).toBe(2);
    }),
  );

  it.effect(
    "refreshes picker openings while search and later pages retain their ref snapshot",
    () =>
      Effect.gen(function* () {
        let repository = ["main"];
        let snapshot = [...repository];
        const client = {
          [WS_METHODS.vcsListRefs]: (input: VcsListRefsInput) =>
            Effect.sync(() => {
              if (input.refresh) snapshot = [...repository];
              const refs = snapshot
                .filter((name) => name.includes(input.query ?? ""))
                .slice(input.cursor ?? 0);
              return {
                ...CACHED_REFS,
                refs: refs.map((name) => ({
                  name,
                  current: name === "main",
                  isDefault: name === "main",
                  worktreePath: null,
                })),
                totalCount: refs.length,
              };
            }),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const read = (query: string, cursor: number | undefined = undefined) =>
          Stream.unwrap(
            makeCachedVcsRefsChanges(vcsRefPageInput("/repo", query, cursor, 100)).pipe(
              Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
              Effect.provideService(
                Persistence.EnvironmentCacheStore,
                cacheWithRefs(Option.none()),
              ),
            ),
          ).pipe(
            Stream.runHead,
            Effect.map((result) => Option.getOrThrow(result).refs.map((ref) => ref.name)),
          );
        expect(yield* read("")).toEqual(["main"]);
        repository = ["main", "release"];
        expect(yield* read("")).toEqual(["main", "release"]);
        repository = ["main", "release", "feature"];
        expect(yield* read("release")).toEqual(["release"]);
        expect(yield* read("", 1)).toEqual(["release"]);
        expect(yield* read("")).toEqual(["main", "release", "feature"]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps reopened picker pages and searches in the new snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let repository = [
          "main",
          ...Array.from({ length: 100 }, (_, i) => `branch${String(i + 1).padStart(3, "0")}`),
        ];
        let snapshot = [...repository];
        const calls: VcsListRefsInput[] = [];
        const client = {
          [WS_METHODS.vcsListRefs]: (input: VcsListRefsInput) =>
            Effect.sync(() => {
              calls.push(input);
              if (input.refresh) snapshot = [...repository];
              const matching = snapshot.filter((name) => name.includes(input.query ?? ""));
              const offset = input.cursor ?? 0;
              const limit = input.limit ?? 100;
              return {
                ...CACHED_REFS,
                refs: matching.slice(offset, offset + limit).map((name) => ({
                  name,
                  current: name === "main",
                  isDefault: name === "main",
                  worktreePath: null,
                })),
                nextCursor: offset + limit < matching.length ? offset + limit : null,
                totalCount: matching.length,
              };
            }),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        );
        const atoms = createVcsEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const page = (cacheKey: string, query = "", cursor?: number) =>
          atoms.listRefs({
            environmentId: TARGET.environmentId,
            input: vcsRefPageInput("/repo", query, cursor, 100),
            cacheKey,
          });
        const first = page("opening-1");
        const later = page("opening-1", "", 100);
        const search = page("opening-1", "branch100");
        const read = (atom: typeof first) =>
          AtomRegistry.getResult(registry, atom, { suspendOnWaiting: false });
        expect((yield* read(first)).refs).toHaveLength(100);
        expect((yield* read(later)).refs.map((ref) => ref.name)).toEqual(["branch100"]);
        expect((yield* read(search)).refs.map((ref) => ref.name)).toEqual(["branch100"]);
        repository = ["main", "new-branch", ...repository.slice(1, 100)];
        const reopened = yield* read(page("opening-2"));
        const reopenedLater = yield* read(page("opening-2", "", 100));
        const reopenedSearch = yield* read(page("opening-2", "branch100"));
        expect(reopened.refs[1]?.name).toBe("new-branch");
        expect(reopenedLater.refs.map((ref) => ref.name)).toEqual(["branch099"]);
        expect(reopenedSearch.refs).toEqual([]);
        expect([...reopened.refs, ...reopenedLater.refs].map((ref) => ref.name)).toEqual(
          repository,
        );
        expect(calls.filter((input) => input.refresh)).toHaveLength(2);
        expect(
          calls
            .filter((input) => input.cursor !== undefined || input.query !== undefined)
            .every((input) => input.refresh === undefined),
        ).toBe(true);
      }),
    ),
  );

  it.effect("emits persisted refs before a live refresh", () =>
    Effect.gen(function* () {
      const client = {
        [WS_METHODS.vcsListRefs]: () => Effect.succeed(LIVE_REFS),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

      const refs = yield* Stream.unwrap(
        makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            cacheWithRefs(Option.some(CACHED_REFS)),
          ),
        ),
      ).pipe(Stream.take(2), Stream.runCollect);

      expect(refs).toEqual([CACHED_REFS, LIVE_REFS]);
    }),
  );

  it.effect("invalidates cached refs when refreshStatus omits the status body", () =>
    Effect.gen(function* () {
      const refsDigest = yield* Ref.make("digest-a");
      const receivedInputs: Array<{
        readonly cwd: string;
        readonly localOnly?: boolean;
        readonly omitResult?: boolean;
      }> = [];
      const client = {
        [WS_METHODS.vcsRefreshStatus]: (input: {
          readonly cwd: string;
          readonly localOnly?: boolean;
          readonly omitResult?: boolean;
        }) => {
          receivedInputs.push(input);
          return Ref.get(refsDigest).pipe(
            Effect.map((digest) =>
              input.omitResult
                ? { omitted: true as const, refsDigest: digest }
                : { ...status(), refsDigest: digest },
            ),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const clears = yield* Ref.make(0);
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            cacheWithRefs(Option.none(), {
              clearVcsRefs: () => Ref.update(clears, (count) => count + 1),
            }),
          ),
        ),
      );
      const atoms = createVcsEnvironmentAtoms(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );

      yield* atoms.refreshStatus.run(registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo", omitResult: true },
      });
      expect(yield* Ref.get(clears)).toBe(1);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(1);

      yield* atoms.refreshStatus.run(registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo", omitResult: true },
      });
      expect(yield* Ref.get(clears)).toBe(1);

      yield* Ref.set(refsDigest, "digest-b");
      yield* atoms.refreshLocalStatusForPicker.run(registry, {
        environmentId: TARGET.environmentId,
        input: { cwd: "/repo" },
      });
      expect(yield* Ref.get(clears)).toBe(2);
      expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(2);
      expect(receivedInputs).toEqual([
        { cwd: "/repo", omitResult: true },
        { cwd: "/repo", omitResult: true },
        { cwd: "/repo", localOnly: true, omitResult: true },
      ]);
    }),
  );
});

describe("shared VCS status streams", () => {
  it.effect(
    "hands off between local-only, full, and full-files status streams with at most one live subscription",
    () =>
      Effect.gen(function* () {
        const subscriptions: VcsStatusSubscriptionInput[] = [];
        let liveStreams = 0;
        let maxLiveStreams = 0;
        const fullEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
        const fullFilesEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
        const localEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
        const client = {
          [WS_METHODS.subscribeVcsStatus]: (input: VcsStatusSubscriptionInput) =>
            Stream.unwrap(
              Effect.sync(() => {
                subscriptions.push(input);
                liveStreams += 1;
                maxLiveStreams = Math.max(maxLiveStreams, liveStreams);
                const queue =
                  input.includeRemote === false
                    ? localEvents
                    : input.omitWorkingTreeFiles === false
                      ? fullFilesEvents
                      : fullEvents;
                return Stream.fromQueue(queue).pipe(
                  Stream.ensuring(
                    Effect.sync(() => {
                      liveStreams -= 1;
                    }),
                  ),
                );
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        );
        const atoms = createVcsEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() =>
            AtomRegistry.make({
              scheduleTask: (task) => {
                let cancelled = false;
                queueMicrotask(() => {
                  if (!cancelled) task();
                });
                return () => {
                  cancelled = true;
                };
              },
            }),
          ),
          (registry) => Effect.sync(() => registry.dispose()),
        );
        const fullAtom = atoms.status({
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo" },
        });
        const explicitFullAtom = atoms.status({
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo", includeRemote: true, omitWorkingTreeFiles: true },
        });
        const fullFilesAtom = atoms.status({
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo", omitWorkingTreeFiles: false },
        });
        const localAtom = atoms.status({
          environmentId: TARGET.environmentId,
          input: { cwd: "/repo", includeRemote: false },
        });
        expect(explicitFullAtom).toBe(fullAtom);

        const waitForStatus = (
          atom: typeof localAtom,
          predicate: (value: VcsStatusResult) => boolean,
        ) =>
          Effect.callback<VcsStatusResult>((resume) => {
            const current = registry.get(atom);
            if (AsyncResult.isSuccess(current) && predicate(current.value)) {
              return resume(Effect.succeed(current.value));
            }
            const cancel = registry.subscribe(atom, (result) => {
              if (AsyncResult.isSuccess(result) && predicate(result.value)) {
                cancel();
                resume(Effect.succeed(result.value));
              }
            });
            return Effect.sync(cancel);
          });

        const localSnapshot = (refName: string, omitFiles = true) => ({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName,
          hasWorkingTreeChanges: !omitFiles,
          workingTree: omitFiles
            ? { files: [], filesOmitted: true, fileCount: 0, insertions: 0, deletions: 0 }
            : {
                files: [{ path: "a.ts", insertions: 2, deletions: 1 }],
                insertions: 2,
                deletions: 1,
              },
          revision: 0,
        });

        // 1. Repository row mounts first: starts a single local-only slim stream.
        const unmountLocal = registry.mount(localAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountLocal));
        yield* Queue.offer(localEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/row"),
          remote: null,
        });
        expect(
          yield* waitForStatus(localAtom, (value) => value.refName === "feature/row"),
        ).toMatchObject({ refName: "feature/row", aheadCount: 0 });
        expect(subscriptions).toEqual([
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
        ]);
        expect(liveStreams).toBe(1);

        // 2. Git actions opens: upgrades to full slim, immediately cancels the local stream, and keeps the cached value.
        const unmountFull = registry.mount(fullAtom);
        expect(AsyncResult.isSuccess(registry.get(fullAtom))).toBe(true);
        yield* Queue.offer(fullEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/full"),
          remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
        });
        expect(
          yield* waitForStatus(fullAtom, (value) => value.refName === "feature/full"),
        ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
        expect(
          yield* waitForStatus(localAtom, (value) => value.refName === "feature/full"),
        ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
        expect(subscriptions).toEqual([
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
        ]);
        expect(liveStreams).toBe(1);
        expect(maxLiveStreams).toBe(1);

        // 3. Commit dialog opens: upgrades to full-files, then closes back to full slim.
        const unmountFullFiles = registry.mount(fullFilesAtom);
        yield* Queue.offer(fullFilesEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/files", false),
          remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
        });
        expect(
          yield* waitForStatus(
            fullFilesAtom,
            (value) => value.refName === "feature/files" && value.workingTree.filesOmitted !== true,
          ),
        ).toMatchObject({
          refName: "feature/files",
          workingTree: { files: [{ path: "a.ts", insertions: 2, deletions: 1 }] },
        });
        expect(subscriptions).toEqual([
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: false },
        ]);
        expect(liveStreams).toBe(1);
        expect(maxLiveStreams).toBe(1);

        unmountFullFiles();
        yield* Effect.promise(() =>
          Promise.resolve()
            .then(() => Promise.resolve())
            .then(() => Promise.resolve()),
        );
        yield* Queue.offer(fullEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/full-after-commit"),
          remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
        });
        expect(
          yield* waitForStatus(fullAtom, (value) => value.refName === "feature/full-after-commit"),
        ).toMatchObject({ refName: "feature/full-after-commit", aheadCount: 3 });
        expect(subscriptions).toEqual([
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: false },
          { cwd: "/repo", omitWorkingTreeFiles: true },
        ]);
        expect(liveStreams).toBe(1);
        expect(maxLiveStreams).toBe(1);

        // 4. Git actions closes: downgrades back to local, immediately cancels the full stream, and retains the last value.
        unmountFull();
        yield* Effect.promise(() =>
          Promise.resolve()
            .then(() => Promise.resolve())
            .then(() => Promise.resolve()),
        );
        expect(AsyncResult.isSuccess(registry.get(localAtom))).toBe(true);
        yield* Queue.offer(localEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/local-only"),
          remote: null,
        });
        expect(
          yield* waitForStatus(localAtom, (value) => value.refName === "feature/local-only"),
        ).toMatchObject({ refName: "feature/local-only", aheadCount: 0 });
        expect(subscriptions).toEqual([
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: false },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
        ]);
        expect(liveStreams).toBe(1);
        expect(maxLiveStreams).toBe(1);

        // 5. Re-open full, then close full and local in the same turn: no trailing local-only RPC opens.
        const unmountFullAgain = registry.mount(fullAtom);
        yield* Queue.offer(fullEvents, {
          _tag: "snapshot",
          local: localSnapshot("feature/full-again"),
          remote: { hasUpstream: true, aheadCount: 1, behindCount: 0, pr: null },
        });
        expect(
          yield* waitForStatus(fullAtom, (value) => value.refName === "feature/full-again"),
        ).toMatchObject({ refName: "feature/full-again", aheadCount: 1 });
        expect(subscriptions).toEqual([
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: false },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
        ]);

        unmountFullAgain();
        unmountLocal();
        yield* Effect.promise(() =>
          Promise.resolve()
            .then(() => Promise.resolve())
            .then(() => Promise.resolve()),
        );
        expect(subscriptions).toEqual([
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: false },
          { cwd: "/repo", omitWorkingTreeFiles: true },
          { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
          { cwd: "/repo", omitWorkingTreeFiles: true },
        ]);
        expect(liveStreams).toBe(1);
        expect(maxLiveStreams).toBe(1);
      }),
  );
});

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: grantedSessions }),
}));
const grantedSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthSourceControlWriteScope],
    }),
  ),
);

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

describe("resolveQuickAction", () => {
  it("commits local changes without pushing when the branch is behind upstream", () => {
    const behind = status({ hasWorkingTreeChanges: true, behindCount: 2 });
    const commit = { label: "Commit", disabled: false, kind: "run_action", action: "commit" };
    expect(resolveQuickAction(behind, false)).toEqual(commit);
    expect(
      resolveQuickAction(
        {
          ...behind,
          pr: {
            number: 13,
            title: "Open PR",
            url: "https://example.com/pr/13",
            baseRef: "main",
            headRef: "feature/test",
            state: "open",
          },
        },
        false,
      ),
    ).toEqual(commit);
  });
});
