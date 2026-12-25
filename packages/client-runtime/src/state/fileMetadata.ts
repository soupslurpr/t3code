import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  FILESYSTEM_METADATA_BATCH_LIMIT,
  FILESYSTEM_METADATA_PATH_MAX_LENGTH,
  type FilesystemEntryMetadata,
} from "@t3tools/contracts/filesystem";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  isAbsolutePath,
  isHostPath,
  isNetworkPath,
  isWindowsAbsolutePath,
  normalizeFileMetadataPath,
  normalizeProjectPathForDispatch,
  resolveWorkspaceFilePath,
} from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  request,
  type EnvironmentRpcFailure,
  EnvironmentRpcUnavailableError,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";
import { isRepositoryCheckpointScope } from "./threadRepositories.ts";

const METADATA_STALE_TIME_MS = 60_000;
const METADATA_CACHE_LIMIT = 1024;

export function isFileMetadataPath(path: string): boolean {
  return (
    isHostPath(path) && !isNetworkPath(path) && path.length <= FILESYSTEM_METADATA_PATH_MAX_LENGTH
  );
}

function metadataLookupPath(path: string): string {
  if (/^~[\\/]+$/.test(path)) return "~/";
  const trimmed = path.trim();
  return isWindowsAbsolutePath(trimmed)
    ? normalizeProjectPathForDispatch(trimmed)
    : normalizeFileMetadataPath(path);
}

function metadataCacheKey(path: string): string {
  const normalized = metadataLookupPath(path);
  return isWindowsAbsolutePath(normalized) ? normalized.replaceAll("/", "\\") : normalized;
}

function metadataInvalidationKey(path: string): string {
  const key = metadataCacheKey(path);
  const windows = isWindowsAbsolutePath(key);
  const slashes = windows ? key.toLowerCase().replaceAll("\\", "/") : key;
  const compact = slashes.replace(/\/+(?:\.(?:\/+|$))*/g, "/");
  const rooted = slashes.startsWith("//") ? "/" + compact : compact;
  return metadataLookupPath(windows ? rooted.replaceAll("/", "\\") : rooted);
}

type Checkpoints = ReadonlyArray<
  Pick<OrchestrationV2Checkpoint, "id" | "status" | "files"> & {
    readonly scopeId?: OrchestrationV2Checkpoint["scopeId"];
  }
>;
type CheckpointScopes = OrchestrationV2ThreadProjection["checkpointScopes"];
export function createCheckpointFileTracker() {
  let previous: (ScopedThreadRef & { cwd: string; checkpoints: Checkpoints }) | null = null;
  return (
    ref: ScopedThreadRef | null,
    cwd: string | null | undefined,
    checkpoints?: Checkpoints,
    checkpointScopes?: CheckpointScopes,
  ) => {
    const before = previous;
    previous = ref && cwd && checkpoints ? { ...ref, cwd, checkpoints } : null;
    if (
      !before ||
      !previous ||
      before.cwd !== previous.cwd ||
      before.environmentId !== previous.environmentId ||
      before.threadId !== previous.threadId ||
      before.checkpoints === previous.checkpoints
    )
      return [];
    return changedCheckpointFilePaths(
      before.checkpoints,
      previous.checkpoints,
      previous.cwd,
      checkpointScopes,
    );
  };
}

function changedCheckpointFilePaths(
  before: Checkpoints,
  after: Checkpoints,
  cwd: string,
  checkpointScopes?: CheckpointScopes,
) {
  const oldById = new Map(before.map((checkpoint) => [checkpoint.id, checkpoint]));
  // A tracked repository's files are relative to its own folder, not the thread's.
  const repositoryCwdByScope = new Map(
    checkpointScopes?.flatMap((scope) =>
      isRepositoryCheckpointScope(scope) ? [[scope.id, scope.cwd] as const] : [],
    ),
  );
  const paths = new Set<string>();
  const add = (checkpoint: Checkpoints[number]) => {
    const root =
      (checkpoint.scopeId !== undefined
        ? repositoryCwdByScope.get(checkpoint.scopeId)
        : undefined) ?? cwd;
    for (const file of checkpoint.files) paths.add(resolveWorkspaceFilePath(file.path, root));
  };
  for (const checkpoint of after) {
    const old = oldById.get(checkpoint.id);
    oldById.delete(checkpoint.id);
    if (old?.files === checkpoint.files && old?.status === checkpoint.status) continue;
    add(checkpoint);
    if (old) add(old);
  }
  for (const checkpoint of oldById.values()) add(checkpoint);
  return [...paths];
}

interface MetadataRevision {
  versions: WeakMap<RpcSession, number>;
  version: number;
}

function isCurrentRevision(session: RpcSession, revision: MetadataRevision): boolean {
  return revision.version === (revision.versions.get(session) ?? 0);
}

interface CachedMetadata {
  value: FilesystemEntryMetadata | null;
  expires: number;
  revision: MetadataRevision;
}

type RetainedMetadata = Map<string, CachedMetadata>;

interface FileMetadataInput {
  path: string;
  threadId?: ThreadId;
}

class FileMetadataRequest extends Request.Class<
  {
    path: string;
    session: RpcSession;
    supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    retained?: RetainedMetadata;
  },
  FilesystemEntryMetadata | null,
  EnvironmentRpcFailure<typeof WS_METHODS.filesystemGetMetadata> | EnvironmentRpcUnavailableError
> {}

export function createFileMetadataAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const cache = new WeakMap<RpcSession, Map<string, CachedMetadata>>();
  const invalidationVersions = new WeakMap<RpcSession, number>();
  // Aliases share an invalidation revision. Their stat requests and cached values keep their casing.
  const versionsForKey = Atom.family((_key: string) => new WeakMap<RpcSession, number>());
  const captureRevision = (session: RpcSession, path: string): MetadataRevision => {
    const versions = versionsForKey(metadataInvalidationKey(path));
    return { versions, version: versions.get(session) ?? 0 };
  };
  const homePaths = new Map<EnvironmentId, Map<string, number>>();
  const retainHomePath = (environmentId: EnvironmentId, input: string) => {
    const path = metadataInvalidationKey(input);
    let paths = homePaths.get(environmentId);
    if (!paths) homePaths.set(environmentId, (paths = new Map()));
    paths.set(path, (paths.get(path) ?? 0) + 1);
    return () => {
      const remaining = paths.get(path)! - 1;
      if (remaining) paths.set(path, remaining);
      else paths.delete(path);
      if (!paths.size) homePaths.delete(environmentId);
    };
  };
  const changedKeys = (environmentId: EnvironmentId, paths: Iterable<string>) => {
    const keys = new Set(Array.from(paths, metadataInvalidationKey));
    const aliases = homePaths.get(environmentId);
    if (!aliases) return keys;
    for (const key of keys) {
      if (!isAbsolutePath(key)) continue;
      const windows = isWindowsAbsolutePath(key);
      const absolute = windows ? key.replaceAll("\\", "/") : key;
      // The host expands ~. Only matching tails need a fresh stat of the authored alias.
      for (const alias of aliases.keys()) {
        const suffix = alias.slice(1).replace(/^.*\/\.\.(?=\/|$)/, "");
        if (suffix && absolute.endsWith(windows ? suffix.toLowerCase() : suffix)) keys.add(alias);
      }
    }
    return keys;
  };
  const retainedThreads = new Map<
    string,
    {
      readers: number;
      sessions: WeakMap<RpcSession, RetainedMetadata>;
      homePaths: Map<string, () => void>;
    }
  >();
  const threadKey = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
  const retainThreadFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      let retained = retainedThreads.get(key);
      if (!retained) {
        retained = { readers: 0, sessions: new WeakMap(), homePaths: new Map() };
        retainedThreads.set(key, retained);
      }
      retained.readers++;
      get.addFinalizer(() => {
        if (--retained.readers === 0) {
          retainedThreads.delete(key);
          for (const release of retained.homePaths.values()) release();
        }
      });
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`file-metadata-thread:${key}`)),
  );
  const revisions = Atom.family((key: string) =>
    Atom.make(0).pipe(
      Atom.setIdleTTL(METADATA_STALE_TIME_MS),
      Atom.withLabel(`file-metadata-revision:${key}`),
    ),
  );
  const revision = (environmentId: EnvironmentId, path: string) =>
    revisions(JSON.stringify([environmentId, metadataInvalidationKey(path)]));
  const homeRevision = Atom.family((key: string) => {
    const [environmentId, path] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get) => {
      get.addFinalizer(retainHomePath(environmentId, path));
      return get(revisions(key));
    }).pipe(Atom.setIdleTTL(METADATA_STALE_TIME_MS));
  });
  const knownEntry = (session: RpcSession, path: string, now: number) => {
    const key = metadataCacheKey(path);
    const cached = cache.get(session)?.get(key);
    return cached && cached.expires > now && isCurrentRevision(session, cached.revision)
      ? cached
      : undefined;
  };
  const remember = (
    session: RpcSession,
    path: string,
    value: FilesystemEntryMetadata | null,
    now: number,
    partial = false,
    revision = captureRevision(session, path),
  ) => {
    let entries = cache.get(session);
    if (!entries) {
      entries = new Map();
      cache.set(session, entries);
    }
    const key = metadataCacheKey(path);
    entries.delete(key);
    const entry = { value, expires: now + METADATA_STALE_TIME_MS, revision };
    entries.set(key, entry);
    for (const thread of retainedThreads.values()) {
      const retained = thread.sessions.get(session);
      const previous = retained?.get(key);
      if (retained && previous)
        retained.set(key, {
          ...entry,
          value:
            partial &&
            value &&
            previous.value?.kind === value.kind &&
            isCurrentRevision(session, previous.revision)
              ? { ...previous.value, ...value }
              : value,
        });
    }
    if (entries.size > METADATA_CACHE_LIMIT) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    return entry;
  };
  const resolver = RequestResolver.makeWith<FileMetadataRequest>({
    batchKey: (entry) => entry.request.session,
    delay: Effect.yieldNow,
    collectWhile: (entries) => entries.size < FILESYSTEM_METADATA_BATCH_LIMIT,
    runAll: Effect.fnUntraced(function* (entries) {
      const session = entries[0].request.session;
      let pending = [...entries];
      while (pending.length > 0) {
        const batch = new Map<string, { index: number; revision: MetadataRevision }>();
        const paths: string[] = [];
        for (const entry of pending) {
          const path = entry.request.path;
          const key = metadataCacheKey(path);
          if (batch.has(key)) continue;
          batch.set(key, { index: paths.length, revision: captureRevision(session, key) });
          paths.push(path);
        }
        const result = yield* request(WS_METHODS.filesystemGetMetadata, { paths }).pipe(
          Effect.provideService(
            EnvironmentSupervisor.EnvironmentSupervisor,
            entries[0].request.supervisor,
          ),
        );
        const now = yield* Clock.currentTimeMillis;
        const retry: typeof pending = [];
        for (const entry of pending) {
          const key = metadataCacheKey(entry.request.path);
          const { index, revision } = batch.get(key)!;
          if (!isCurrentRevision(session, revision)) {
            retry.push(entry);
            continue;
          }
          const value = result.entries[index] ?? null;
          const cached = remember(session, key, value, now, false, revision);
          entry.request.retained?.set(key, cached);
          entry.completeUnsafe(Exit.succeed(value));
        }
        pending = retry;
      }
    }),
  });

  const metadataFamily = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:filesystem:metadata",
    staleTimeMs: METADATA_STALE_TIME_MS,
    idleTtlMs: METADATA_STALE_TIME_MS,
    execute: Effect.fnUntraced(function* (input: FileMetadataInput) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (session._tag === "None") return null;
      const thread = input.threadId
        ? retainedThreads.get(
            threadKey({ environmentId: supervisor.target.environmentId, threadId: input.threadId }),
          )
        : undefined;
      const key = metadataCacheKey(input.path);
      if (thread && key.startsWith("~/") && !thread.homePaths.has(key)) {
        thread.homePaths.set(key, retainHomePath(supervisor.target.environmentId, key));
      }
      let retained = thread?.sessions.get(session.value);
      if (thread && !retained) {
        retained = new Map();
        thread.sessions.set(session.value, retained);
      }
      const retainedEntry = retained?.get(key);
      const now = yield* Clock.currentTimeMillis;
      // Agents mention paths before creating them, so misses must still expire within a thread.
      if (
        retainedEntry &&
        isCurrentRevision(session.value, retainedEntry.revision) &&
        (retainedEntry.value !== null || retainedEntry.expires > now)
      )
        return retainedEntry.value;
      const cached = knownEntry(session.value, input.path, now);
      if (cached) {
        retained?.set(key, cached);
        return cached.value;
      }
      return yield* Effect.request(
        new FileMetadataRequest({
          path: input.path,
          session: session.value,
          supervisor,
          ...(retained ? { retained } : {}),
        }),
        resolver,
      );
    }),
    refreshTrigger: ({
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: FileMetadataInput;
    }) =>
      input.path.startsWith("~/")
        ? homeRevision(JSON.stringify([environmentId, metadataInvalidationKey(input.path)]))
        : revision(environmentId, input.path),
  });
  const refreshMissing = Atom.family((query: ReturnType<typeof metadataFamily>) => {
    const retry = query.pipe(Atom.withRefresh(METADATA_STALE_TIME_MS), Atom.setIdleTTL(0));
    return Atom.transform(
      query,
      (get) => {
        const result = get(query);
        return Option.exists(AsyncResult.value(result), (value) => value === null)
          ? get(retry)
          : result;
      },
      { initialValueTarget: query },
    ).pipe(Atom.setIdleTTL(0));
  });
  const queryFor = ({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: FileMetadataInput;
  }) => {
    return metadataFamily({
      environmentId,
      input: { ...input, path: metadataLookupPath(input.path) },
    });
  };
  const metadata = (target: Parameters<typeof queryFor>[0]) => refreshMissing(queryFor(target));
  const noKind = Atom.make(null);
  const kindByQuery = Atom.family((query: ReturnType<typeof queryFor>) =>
    Atom.map(query, (result) =>
      result._tag === "Success" && !result.waiting ? (result.value?.kind ?? null) : null,
    ).pipe(Atom.setIdleTTL(0)),
  );
  const confirmedKind = (target: Parameters<typeof queryFor>[0]) => {
    if (!isFileMetadataPath(target.input.path)) return noKind;
    return kindByQuery(queryFor(target));
  };

  const rememberEntries = Effect.fnUntraced(function* (
    cwd: string,
    entries: ReadonlyArray<ProjectEntry>,
    isCurrent?: (session: RpcSession) => boolean,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.get(supervisor.session);
    if (session._tag === "None") return;
    const now = yield* Clock.currentTimeMillis;
    if (isCurrent && !isCurrent(session.value)) return;
    for (const entry of entries) {
      const path = resolveWorkspaceFilePath(entry.path, cwd);
      if (entry.kind === "directory") {
        if (knownEntry(session.value, path, now)?.value?.kind !== "directory")
          remember(session.value, path, { kind: "directory" }, now, true);
        continue;
      }

      // A file listing can invalidate the cached kind but only a stat supplies full metadata.
      const key = metadataCacheKey(path);
      const cached = cache.get(session.value);
      const previous = cached?.get(key);
      if (previous?.value?.kind === "file" && isCurrentRevision(session.value, previous.revision))
        continue;
      cached?.delete(key);
      for (const thread of retainedThreads.values()) {
        const retained = thread.sessions.get(session.value);
        const previous = retained?.get(key);
        if (previous && previous.value?.kind !== "file") retained?.delete(key);
      }
    }
  });

  const invalidate = Effect.fn("FileMetadata.invalidate")(function* (paths: Iterable<string>) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.get(supervisor.session);
    if (session._tag === "Some") {
      invalidationVersions.set(session.value, (invalidationVersions.get(session.value) ?? 0) + 1);
      for (const key of changedKeys(supervisor.target.environmentId, paths)) {
        const versions = versionsForKey(key);
        versions.set(session.value, (versions.get(session.value) ?? 0) + 1);
      }
    }
  });

  const rememberFile = Effect.fnUntraced(function* (
    cwd: string,
    file: { relativePath: string; byteLength: number },
    isCurrent?: (session: RpcSession) => boolean,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* SubscriptionRef.get(supervisor.session);
    if (session._tag === "None") return;
    const path = resolveWorkspaceFilePath(file.relativePath, cwd);
    const now = yield* Clock.currentTimeMillis;
    if (isCurrent && !isCurrent(session.value)) return;
    const previous = knownEntry(session.value, path, now)?.value;
    remember(
      session.value,
      path,
      {
        ...previous,
        kind: "file",
        byteLength: file.byteLength,
      },
      now,
      true,
    );
  });

  const seedAfterRead =
    /* Metadata seeding runs on every file read and is covered by the read operation. */
    Effect.fnUntraced(function* <A, ReadError, ReadServices>(
      read: Effect.Effect<A, ReadError, ReadServices>,
      seed: (
        result: A,
        isCurrent: (session: RpcSession) => boolean,
      ) => Effect.Effect<void, never, EnvironmentSupervisor.EnvironmentSupervisor>,
    ) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      const version = session._tag === "Some" ? (invalidationVersions.get(session.value) ?? 0) : 0;
      const result = yield* read;
      // Seeding is optional. Any intervening invalidation or reconnect makes
      // the old response unsuitable for the current metadata cache.
      yield* seed(
        result,
        (current) =>
          session._tag === "Some" &&
          current === session.value &&
          (invalidationVersions.get(current) ?? 0) === version,
      );
      return result;
    });

  const refreshPaths = (
    environmentId: EnvironmentId,
    paths: Iterable<string>,
    registry: AtomRegistry.AtomRegistry,
  ) => {
    for (const key of changedKeys(environmentId, paths)) {
      const signal = revision(environmentId, key);
      registry.set(signal, registry.get(signal) + 1);
    }
  };

  return {
    metadata,
    confirmedKind,
    retainThread: (ref: ScopedThreadRef) => retainThreadFamily(threadKey(ref)),
    rememberEntries,
    rememberFile,
    seedAfterRead,
    invalidate,
    refreshPaths,
  };
}
