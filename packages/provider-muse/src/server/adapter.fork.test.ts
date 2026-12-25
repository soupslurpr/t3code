import { museModelCapabilities } from "./modelCatalog.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MspError, ProtocolError, spawnMspConnection } from "@muse-code/sdk";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { MUSE_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { MuseSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { MuseItem } from "./protocol.ts";
import { createMuseSdkHost, type MuseSdkHost, type MuseSdkHostOptions } from "./sdk.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeMuseAdapter, type MuseAdapterOptions } from "./adapter.ts";

const testLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const MUSE_PROVIDER = ProviderDriverKind.make("muse");
const INSTANCE_ID = ProviderInstanceId.make("muse_work");
const THREAD_ID = ThreadId.make("thread-muse-test");
const MODEL = "muse-spark-1.3-contributor";
const museSettings = Schema.decodeSync(MuseSettings)({ enabled: true });
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});
const modelSelection = (instanceId = INSTANCE_ID) => ({
  instanceId,
  model: MODEL,
  options: [{ id: "reasoningEffort", value: "max" }],
});

interface NativeCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly commandId?: string;
}

function pendingPromise<A>() {
  let resolve!: (value: A) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<A>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// Match the SDK: handler registration returns void.
const makeFakeMuse = Effect.fnUntraced(function* (idPrefix = "native", disposition?: string) {
  const requests = yield* Queue.unbounded<NativeCall>();
  const calls: NativeCall[] = [];
  const closed = pendingPromise<void>();
  const exited = pendingPromise<Awaited<MuseSdkHost["exited"]>>();
  let notify: Parameters<MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let sequence = 0;
  let sessionId = "";
  const closing = pendingPromise<void>();
  let closeCount = 0;
  let closeGate: Promise<void> | undefined;
  let onProcessExit: MuseSdkHostOptions["onProcessExit"];
  let history: MuseItem[] = [];
  const responses = new Map<
    string,
    Array<Promise<Record<string, unknown>> | Record<string, unknown> | Error>
  >();
  const respond = async (call: NativeCall): Promise<Record<string, unknown>> => {
    calls.push(call);
    Queue.offerUnsafe(requests, call);
    if (["session/start", "session/resume", "session/read"].includes(call.method)) {
      sessionId = String(call.params.sessionId);
    }
    const queued = responses.get(call.method)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return queued;
    switch (call.method) {
      case "session/start":
      case "session/resume":
      case "session/read":
        sessionId = String(call.params.sessionId);
        return {
          session: { sessionId, modelId: MODEL, activeTurnId: null },
          history: { items: history },
        };
      case "turn/start":
        return { turnId: call.commandId, ...(disposition ? { disposition } : {}) };
      case "turn/steer":
        return { turnId: call.params.expectedTurnId };
      case "session/compact":
        return { status: "accepted" };
      default:
        return {};
    }
  };
  const host: MuseSdkHost = {
    connection: {
      mintCommandId: () => `${idPrefix}-${++sequence}`,
      command: (method, params, options) =>
        respond({
          method,
          params,
          ...(options?.commandId ? { commandId: options.commandId } : {}),
        }),
      request: (method, params = {}) => respond({ method, params }),
      onNotification: (handler) => {
        notify = handler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: closed.promise,
    },
    initializeResult: { grantedCapabilities: [], museHome: "/test/muse" },
    exited: exited.promise,
    close: async () => {
      closeCount += 1;
      closing.resolve();
      await closeGate;
      closed.resolve();
      exited.resolve({ code: 0, signal: null });
    },
  };
  return {
    host,
    calls,
    closeCount: () => closeCount,
    closing: closing.promise,
    observeProcessExit: (callback: MuseSdkHostOptions["onProcessExit"]) => {
      onProcessExit = callback;
    },
    exitProcess: () => Effect.sync(() => onProcessExit?.({ code: 1, signal: null })),
    holdClose: (gate: Promise<void>) => {
      closeGate = gate;
    },
    disconnect: () =>
      Effect.sync(() => {
        closed.resolve();
        exited.resolve({ code: 1, signal: null });
      }),
    setHistory: (items: MuseItem[]) => {
      history = items;
    },
    queueResponse: (
      method: string,
      result: Record<string, unknown> | Promise<Record<string, unknown>> | Error,
    ) => {
      responses.set(method, [...(responses.get(method) ?? []), result]);
    },
    emit: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => {
        notify({ jsonrpc: "2.0", method, params: { sessionId, ...params } });
      }),
    emitHostWide: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => {
        notify({ jsonrpc: "2.0", method, params });
      }),
    takeCall: Effect.fnUntraced(function* (method?: string) {
      while (true) {
        const call = yield* Queue.take(requests);
        if (method === undefined || call.method === method) return call;
      }
    }),
  };
});

const makeHarness = Effect.fnUntraced(function* (
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  instanceId = INSTANCE_ID,
  initialNativeThreadId?: string,
  replacement?: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  existingProviderThread?: OrchestrationV2ProviderThread,
  policy = runtimePolicy,
  overrides: Pick<
    MuseAdapterOptions,
    "createHost" | "nativeEventLogger" | "modelCatalog" | "continuationRequests" | "onUsageLimits"
  > = {},
) {
  let hostCount = 0;
  const adapter = yield* makeMuseAdapter({
    instanceId,
    settings: museSettings,
    environment: { PATH: "/fake/bin" },
    createHost: async (options) => {
      assert.strictEqual(options.environment?.PATH, "/fake/bin");
      assert.isString(options.environment?.T3CODE_THREAD_ID);
      assert.deepStrictEqual(Object.keys(options.environment ?? {}).toSorted(), [
        "PATH",
        "T3CODE_THREAD_ID",
      ]);
      const selected = hostCount++ === 0 ? fake : (replacement ?? fake);
      const attempt = await options.prepareAttempt?.(options.launch!);
      const processExited = pendingPromise<Awaited<MuseSdkHost["exited"]>>();
      selected.observeProcessExit((exit) => {
        processExited.resolve(exit);
        attempt?.onProcessExit(exit);
        options.onProcessExit?.(exit);
      });
      let closing: Promise<void> | undefined;
      return {
        ...selected.host,
        processExited: processExited.promise,
        close: () => (closing ??= selected.host.close().finally(() => attempt?.close())),
      };
    },
    ...overrides,
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: ProviderSessionId.make(`session-${instanceId}`),
    modelSelection: modelSelection(instanceId),
    runtimePolicy: policy,
    ...(initialNativeThreadId ? { initialNativeThreadId } : {}),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const allEvents: ProviderAdapter.ProviderAdapterEvent[] = [];
  const eventsEnded = yield* Deferred.make<Exit.Exit<void, Stream.Error<typeof runtime.events>>>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        allEvents.push(event);
        yield* Queue.offer(emitted, event);
      }),
    ),
    Effect.exit,
    Effect.flatMap((exit) => Deferred.succeed(eventsEnded, exit)),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({
    threadId: THREAD_ID,
    modelSelection: modelSelection(instanceId),
    runtimePolicy: policy,
    ...(existingProviderThread ? { existingProviderThread } : {}),
  });
  const takeEvent = Effect.fnUntraced(function* <
    T extends ProviderAdapter.ProviderAdapterEvent["type"],
  >(
    type: T,
    predicate: (
      event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>,
    ) => boolean = () => true,
  ) {
    while (true) {
      const event = yield* Queue.take(emitted);
      if (
        event.type === type &&
        predicate(event as Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>)
      ) {
        return event as Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>;
      }
    }
  });
  return { adapter, runtime, providerThread, takeEvent, allEvents, policy, eventsEnded };
});

const preallocatedProviderThread = Effect.fnUntraced(function* () {
  const now = yield* DateTime.now;
  return {
    id: ProviderThreadId.make("preallocated-muse-thread"),
    driver: MUSE_PROVIDER,
    providerInstanceId: INSTANCE_ID,
    providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
    appThreadId: THREAD_ID,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  } satisfies OrchestrationV2ProviderThread;
});

const turnInput = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
  runOrdinal = 1,
  policy = runtimePolicy,
): Effect.fn.Return<ProviderAdapter.ProviderAdapterTurnInput> {
  const now = yield* DateTime.now;
  const threadId = providerThread.appThreadId ?? THREAD_ID;
  const selection = modelSelection(providerThread.providerInstanceId);
  const appThread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project-muse-test"),
    title: "Muse test",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: providerThread.providerInstanceId,
    modelSelection: selection,
    runtimeMode: policy.runtimeMode,
    interactionMode: policy.interactionMode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    appThread,
    threadId,
    runId: RunId.make(`run-${runOrdinal}`),
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`attempt-${runOrdinal}`),
    rootNodeId: NodeId.make(`root-${runOrdinal}`),
    providerThread,
    message: {
      messageId: MessageId.make(`message-${runOrdinal}`),
      text: "Hello Muse",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: selection,
    runtimePolicy: policy,
  };
});

const startConversation = Effect.fnUntraced(function* (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  ordinal = 1,
) {
  yield* harness.runtime.startTurn(
    yield* turnInput(harness.providerThread, ordinal, harness.policy),
  );
  const call = yield* fake.takeCall("turn/start");
  const event = yield* harness.takeEvent(
    "provider_turn.updated",
    (event) => event.providerTurn.status === "running",
  );
  return { nativeId: call.commandId!, providerTurn: event.providerTurn };
});

const startJoinedConversation = Effect.fnUntraced(function* () {
  const fake = yield* makeFakeMuse("native", "queued");
  const offers = yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
  const harness = yield* makeHarness(
    fake,
    INSTANCE_ID,
    undefined,
    undefined,
    undefined,
    runtimePolicy,
    {
      continuationRequests: {
        offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
      },
    },
  );
  yield* fake.emit("turn/started", { turnId: "report-1" });
  yield* Queue.take(offers);
  const turn = yield* startConversation(harness, fake);
  const input = yield* turnInput(harness.providerThread);
  return { fake, harness, ...turn, input };
});

describe("MuseAdapter (fork)", () => {
  it.live.each([
    { scoped: false, refusals: 1, inheritedStdio: false },
    { scoped: false, refusals: 2, inheritedStdio: false },
    { scoped: false, refusals: 3, inheritedStdio: false },
    { scoped: true, refusals: 1, inheritedStdio: false },
    { scoped: true, refusals: 2, inheritedStdio: false },
    { scoped: true, refusals: 3, inheritedStdio: false },
    { scoped: true, refusals: 1, inheritedStdio: true },
  ])(
    "keeps the selected native host usable after $refusals refusals, scoped=$scoped, inheritedStdio=$inheritedStdio",
    ({ scoped, refusals, inheritedStdio }) =>
      Effect.gen(function* () {
        if (inheritedStdio && (yield* HostProcess.Platform) === "win32") return;
        const fake = yield* makeFakeMuse();
        const lifecycle: string[] = [];
        const rawExits: Array<NonNullable<MuseSdkHostOptions["onProcessExit"]>> = [];
        const holderReady = pendingPromise<number>();
        let holderPid: number | undefined;
        let holderRecorded = false;
        let stderr = "";
        let selectedHost: MuseSdkHost | undefined;
        let wraps = 0;
        let spawns = 0;
        const registeredPids = new Map<
          number,
          {
            readonly agent: string;
            readonly threadId?: string | undefined;
            readonly registeredAt: number;
          }
        >();
        let processRegistrations = 0;
        const reapHolder = () => {
          if (holderPid === undefined) return;
          try {
            process.kill(holderPid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
          holderPid = undefined;
        };
        const fixture = `
        const keys = ['runtime_capabilities.plugin:tbh-reminders:reminder:goal-reminder.enabled',
          'runtime_capabilities.plugin:tbh-reminders:reminder:skill-reminder.enabled',
          'context_compaction.provider_context_limit_tokens'].slice(0, ${refusals});
        const refused = keys.find(key => process.argv.some(arg => arg.startsWith(key + '=')));
        if (refused) {
          const exit = () => process.stderr.write('muse serve: -c ' + refused + ': refusing run: unknown key\\n', () => process.exit(3));
          if (${inheritedStdio}) {
            const holder = require('node:child_process').spawn(process.execPath, ['-e',
              'process.send("ready", () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });'],
              {detached: true, stdio: ['ignore', 1, 2, 'ipc']});
            holder.once('message', () => process.stderr.write('t3-holder:' + holder.pid + '\\n', exit));
          } else exit();
        } else {
          require('node:readline').createInterface({input: process.stdin}).on('line', line => {
            const frame = JSON.parse(line);
            if (frame.id === undefined) return;
            if (frame.method === 'fixture/exit') { process.stderr.write('selected-host-stderr\\n', () => process.exit(23)); return; }
            let result = {};
            if (frame.method === 'initialize') result = {schema: {version: 1, fingerprint: 't3-native-retry'}, grantedCapabilities: []};
            if (frame.method === 'session/start') result = {session: {sessionId: frame.params.sessionId, modelId: ${JSON.stringify(MODEL)}, activeTurnId: null}, history: {items: []}};
            if (frame.method === 'turn/start') result = {turnId: frame.params.commandId};
            process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: frame.id, result}) + '\\n');
          });
        }`;
        yield* Effect.gen(function* () {
          const harness = yield* makeHarness(
            fake,
            INSTANCE_ID,
            undefined,
            undefined,
            undefined,
            runtimePolicy,
            {
              createHost: async (options) => {
                const host = await createMuseSdkHost(options, (spawnOptions) => {
                  const attempt = ++spawns;
                  lifecycle.push(`spawn:${attempt}`);
                  rawExits.push(spawnOptions.onProcessExit!);
                  const native = spawnMspConnection({
                    ...spawnOptions,
                    onStderr: (chunk) => {
                      stderr += chunk;
                      const pid = /t3-holder:(\d+)\n/.exec(stderr)?.[1];
                      if (pid && !holderRecorded) {
                        holderRecorded = true;
                        holderPid = Number(pid);
                        holderReady.resolve(holderPid);
                      }
                    },
                  });
                  const close = native.close.bind(native);
                  native.close = async () => {
                    const exit = await close();
                    lifecycle.push(`closed:${attempt}`);
                    return exit;
                  };
                  return native;
                });
                selectedHost = host;
                return host;
              },
            },
          );
          for (const oldExit of rawExits.slice(0, -1)) oldExit({ code: 99, signal: null });
          yield* Effect.promise(() => selectedHost!.connection.request("fixture/barrier", {}));
          yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread));
          yield* harness.takeEvent(
            "provider_turn.updated",
            (event) => event.providerTurn.status === "running",
          );
          assert.strictEqual(wraps, refusals + 1);
          assert.strictEqual(spawns, refusals + 1);
          if (!scoped) {
            assert.strictEqual(processRegistrations, refusals + 1);
            assert.strictEqual(registeredPids.size, 1);
          }
          for (let attempt = 1; attempt <= refusals; attempt++) {
            assert.include(lifecycle, `closed:${attempt}`);
            assert.isBelow(
              lifecycle.indexOf(`closed:${attempt}`),
              lifecycle.indexOf(`spawn:${attempt + 1}`),
            );
            if (scoped) {
              assert.include(lifecycle, `stopped:${attempt}`);
              assert.isBelow(
                lifecycle.indexOf(`stopped:${attempt}`),
                lifecycle.indexOf(`spawn:${attempt + 1}`),
              );
            }
          }
          assert.isFalse(
            harness.allEvents.some(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.status === "error",
            ),
          );
          assert.isFalse(lifecycle.includes(`closed:${refusals + 1}`));
          assert.isFalse(lifecycle.includes(`stopped:${refusals + 1}`));
          yield* Effect.promise(() =>
            selectedHost!.connection.request("fixture/exit", {}).catch(() => {}),
          );
          const terminal = yield* harness.takeEvent("turn.terminal");
          assert.strictEqual(terminal.status, "failed");
          assert.include(JSON.stringify(terminal.failure), "23");
          assert.include(JSON.stringify(terminal.failure), "selected-host-stderr");
          yield* Deferred.await(harness.eventsEnded);
          assert.strictEqual(
            harness.allEvents.filter((event) => event.type === "turn.terminal").length,
            1,
          );
        }).pipe(
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            processes: {
              roots: registeredPids,
              register: (pid, agent, threadId) => {
                processRegistrations++;
                registeredPids.set(pid, {
                  agent,
                  threadId,
                  registeredAt: processRegistrations,
                });
                return () => {
                  registeredPids.delete(pid);
                };
              },
            },
            wrap: () =>
              Effect.sync(() => {
                wraps++;
                return {
                  command: process.execPath,
                  args: ["-e", fixture, "--"],
                  ...(scoped ? { unit: `retry-${wraps}` } : {}),
                };
              }),
            confirmStopped: (unit) =>
              Effect.sync(() => lifecycle.includes(`stopped:${unit.slice(6)}`)),
            stop: (unit) =>
              Effect.gen(function* () {
                if (inheritedStdio && unit === "retry-1") {
                  yield* Effect.promise(() => holderReady.promise);
                  reapHolder();
                }
                lifecycle.push(`stopped:${unit.slice(6)}`);
              }),
          }),
          Effect.ensuring(Effect.sync(reapHolder)),
        );
        assert.strictEqual(
          lifecycle.filter((event) => event.startsWith("closed:")).length,
          refusals + 1,
        );
        assert.strictEqual(
          lifecycle.filter((event) => event.startsWith("stopped:")).length,
          scoped ? refusals + 1 : 0,
        );
        assert.strictEqual(registeredPids.size, 0);
      }).pipe(Effect.provide(testLayer)),
  );

  it.live.each([false, true])(
    "relaunches a broken native host with fresh attempt identities, scoped=%s",
    (scoped) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const confirming = yield* Deferred.make<void>();
        const confirmed = yield* Deferred.make<void>();
        const scopes: string[] = [];
        const stopped: string[] = [];
        const closedAttempts: number[] = [];
        const rawExits: Array<NonNullable<MuseSdkHostOptions["onProcessExit"]>> = [];
        let selected: MuseSdkHost | undefined;
        let spawns = 0;
        const fixture = String.raw`
        if (process.argv.includes('runtime_capabilities.plugin:tbh-reminders:reminder:goal-reminder.enabled=false')) {
          process.stderr.write('muse serve: -c runtime_capabilities.plugin:tbh-reminders:reminder:goal-reminder.enabled: refusing run: unknown key\n', () => process.exit(3));
        } else {
          let sessionId, turnId;
          const send = frame => process.stdout.write(JSON.stringify(frame)+'\n');
          require('node:readline').createInterface({input:process.stdin}).on('line', line => {
            const frame = JSON.parse(line); if (frame.id === undefined) return;
            if (frame.method === 'fixture/exit') { process.stderr.write('first-selected-host\n', () => process.exit(41)); return; }
            let result = {};
            if (frame.method === 'initialize') result = {schema:{version:1,fingerprint:'t3-relaunch'},grantedCapabilities:[]};
            if (frame.method === 'session/start' || frame.method === 'session/resume') {
              sessionId = frame.params.sessionId;
              result = {session:{sessionId,modelId:'muse-spark-1.3-contributor',activeTurnId:null},history:{items:[]}};
            }
            if (frame.method === 'turn/start') { turnId = frame.params.commandId; result = {turnId}; }
            send({jsonrpc:'2.0',id:frame.id,result});
            if (frame.method === 'fixture/complete') send({jsonrpc:'2.0',method:'turn/completed',params:{sessionId,turnId,terminal:'completed'}});
          });
        }`;
        yield* Effect.gen(function* () {
          const opening = yield* makeHarness(
            fake,
            INSTANCE_ID,
            undefined,
            undefined,
            undefined,
            runtimePolicy,
            {
              createHost: async (options) => {
                const host = await createMuseSdkHost(options, (input) => {
                  const id = ++spawns;
                  rawExits.push(input.onProcessExit!);
                  const native = spawnMspConnection(input);
                  const close = native.close.bind(native);
                  native.close = async () => {
                    const result = await close();
                    closedAttempts.push(id);
                    return result;
                  };
                  return native;
                });
                selected = host;
                return host;
              },
            },
          ).pipe(Effect.forkChild({ startImmediately: true }));
          if (scoped) {
            yield* Effect.raceFirst(
              Deferred.await(confirming),
              Fiber.join(opening).pipe(
                Effect.andThen(Effect.die("Retried before scope confirmation")),
              ),
            );
            assert.strictEqual(spawns, 1);
            assert.deepStrictEqual(closedAttempts, [1]);
            assert.deepStrictEqual(stopped, ["relaunch-1"]);
            yield* Deferred.succeed(confirmed, undefined);
          }
          const harness = yield* Fiber.join(opening);
          assert.strictEqual(spawns, 2);
          yield* Effect.promise(() =>
            selected!.connection.request("fixture/exit", {}).catch(() => {}),
          );
          const failure = yield* harness.takeEvent(
            "provider_session.updated",
            (event) => event.providerSession.status === "error",
          );
          assert.include(failure.providerSession.lastError!, "41");
          assert.include(failure.providerSession.lastError!, "first-selected-host");
          yield* Effect.promise(() => selected!.close());
          assert.deepStrictEqual(closedAttempts, [1, 2]);
          const renewed = yield* harness.runtime.ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection(),
            runtimePolicy,
            existingProviderThread: harness.providerThread,
          });
          assert.strictEqual(spawns, 4);
          assert.strictEqual(scopes.length, 4);
          assert.strictEqual(new Set(scopes).size, 4);
          for (const exit of rawExits.slice(0, -1)) exit({ code: 99, signal: null });
          yield* Effect.promise(() => selected!.connection.request("fixture/barrier", {}));
          yield* harness.runtime.startTurn(yield* turnInput(renewed));
          yield* harness.takeEvent(
            "provider_turn.updated",
            (event) => event.providerTurn.status === "running",
          );
          assert.strictEqual(spawns, 4);
          assert.isFalse(closedAttempts.includes(4));
          assert.isFalse(stopped.includes("relaunch-4"));
          assert.strictEqual(
            harness.allEvents.filter(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.status === "error",
            ).length,
            1,
          );
          yield* Effect.promise(() => selected!.connection.request("fixture/complete", {}));
          assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
        }).pipe(
          Effect.ensuring(Deferred.succeed(confirmed, undefined)),
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: () =>
              Effect.sync(() => {
                const unit = `relaunch-${scopes.length + 1}`;
                scopes.push(unit);
                return {
                  command: process.execPath,
                  args: ["-e", fixture, "--"],
                  ...(scoped ? { unit } : {}),
                };
              }),
            stop: (unit) =>
              Effect.sync(() => {
                stopped.push(unit);
              }),
            confirmStopped: (unit) =>
              Effect.gen(function* () {
                if (unit === "relaunch-1") {
                  yield* Deferred.succeed(confirming, undefined);
                  yield* Deferred.await(confirmed);
                }
                return stopped.includes(unit);
              }),
          }),
        );
        assert.deepStrictEqual(closedAttempts, [1, 2, 3, 4]);
        assert.deepStrictEqual(
          stopped,
          scoped ? ["relaunch-1", "relaunch-2", "relaunch-3", "relaunch-4"] : [],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.live.each(["missing", "false"] as const)(
    "refuses scoped retry with %s cleanup confirmation",
    (confirmation) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        let spawns = 0;
        let stops = 0;
        const fixture = String.raw`
          const refused = process.argv.includes('runtime_capabilities.plugin:tbh-reminders:reminder:goal-reminder.enabled=false');
          if (refused) process.stderr.write('muse serve: -c runtime_capabilities.plugin:tbh-reminders:reminder:goal-reminder.enabled: refusing run: unknown key\n', () => process.exit(3));
          else require('node:readline').createInterface({input:process.stdin}).on('line', line => {
            const frame = JSON.parse(line); if (frame.id === undefined) return;
            const result = frame.method === 'initialize' ? {schema:{version:1,fingerprint:'t3-confirmation'},grantedCapabilities:[]} : frame.method === 'session/start' ? {session:{sessionId:frame.params.sessionId,modelId:'muse-spark-1.3-contributor',activeTurnId:null},history:{items:[]}} : {};
            process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,result})+'\n');
          });`;
        const result = yield* makeHarness(
          fake,
          INSTANCE_ID,
          undefined,
          undefined,
          undefined,
          runtimePolicy,
          {
            createHost: (options) =>
              createMuseSdkHost(options, (input) => {
                spawns++;
                return spawnMspConnection(input);
              }),
          },
        ).pipe(
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: () =>
              Effect.succeed({
                command: process.execPath,
                args: ["-e", fixture, "--"],
                unit: "t3code-muse-unconfirmed.scope",
              }),
            stop: () =>
              Effect.sync(() => {
                stops++;
              }),
            ...(confirmation === "false" ? { confirmStopped: () => Effect.succeed(false) } : {}),
          }),
          Effect.exit,
        );
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.nestedPropertyVal(
            Cause.squash(result.cause),
            "cause.message",
            "connection reached EOF",
          );
        assert.strictEqual(spawns, 1);
        assert.strictEqual(stops, 1);
      }).pipe(Effect.provide(testLayer)),
  );

  describe.each(["muse-wonder-full-1.0", "muse-wonder-1.0"])("%s defaults", (modelId) => {
    it.effect.each([
      { name: "advertised XHigh", variants: ["high", "xhigh", "max"], expected: "xhigh" },
      { name: "lower High", variants: ["high", "max"], expected: "high" },
      { name: "above-only unset", variants: ["max", "ultra"], expected: undefined },
      { name: "large lower drop", variants: ["low", "max"], expected: "low" },
      { name: "saved Max", variants: ["high", "xhigh", "max"], saved: "max", expected: "max" },
      { name: "saved Ultra", variants: ["max", "ultra"], saved: "ultra", expected: "ultra" },
      { name: "unknown capabilities", variants: "unknown" as const, expected: "high" },
      { name: "missing discovery", missing: true, expected: "high" },
      {
        name: "account default model",
        variants: ["high", "xhigh", "max"],
        useDefault: true,
        expected: "xhigh",
      },
    ])(`sends the approved ${modelId} effort for $name`, (row) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(
          fake,
          INSTANCE_ID,
          undefined,
          undefined,
          undefined,
          runtimePolicy,
          {
            modelCatalog: Effect.succeed(
              row.missing
                ? []
                : [
                    {
                      slug: modelId,
                      name: modelId,
                      isCustom: false,
                      isDefault: true,
                      capabilities: museModelCapabilities({
                        modelId,
                        variants: row.variants,
                        defaultReasoningEffort: "max",
                      }),
                    },
                  ],
            ),
          },
        );
        const input = yield* turnInput(harness.providerThread);
        const selection = {
          instanceId: INSTANCE_ID,
          model: row.useDefault ? MUSE_DEFAULT_MODEL : modelId,
          options: row.saved === undefined ? [] : [{ id: "reasoningEffort", value: row.saved }],
        };
        yield* harness.runtime.startTurn({
          ...input,
          modelSelection: selection,
          appThread: { ...input.appThread, modelSelection: selection },
        });
        const call = yield* fake.takeCall("turn/start");
        assert.strictEqual(call.params.reasoningEffort, row.expected);
        assert.strictEqual(
          Object.hasOwn(call.params, "reasoningEffort"),
          row.expected !== undefined,
        );
        yield* fake.emit("turn/completed", { turnId: call.commandId, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });
  it.effect("retries a rejected native resume with a cleared ref on the same healthy host", () =>
    Effect.gen(function* () {
      for (const [kind, message] of [
        ["sessionNotFound", "Saved session is absent"],
        ["notFound", "Saved session is absent"],
        ["internal", "internal error: session MCP base configuration is unavailable"],
      ] as const) {
        const fake = yield* makeFakeMuse();
        const allocated = yield* preallocatedProviderThread();
        let hostStarts = 0;
        const adapter = yield* makeMuseAdapter({
          instanceId: INSTANCE_ID,
          settings: museSettings,
          environment: { PATH: "/fake/bin" },
          createHost: async () => {
            hostStarts++;
            return fake.host;
          },
        });
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make(`rejected-${kind}`),
          modelSelection: modelSelection(),
          runtimePolicy,
          initialNativeThreadId: "saved-session",
        });
        fake.queueResponse(
          "session/resume",
          new MspError({ code: -32000, message, data: { kind } }),
        );
        const failed = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection(),
            runtimePolicy,
            existingProviderThread: {
              ...allocated,
              nativeThreadRef: {
                driver: MUSE_PROVIDER,
                nativeId: "saved-session",
                strength: "strong",
              },
            },
          })
          .pipe(Effect.exit);
        assert.strictEqual(failed._tag, "Failure");
        assert.strictEqual(fake.closeCount(), 0);
        const fresh = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy,
          existingProviderThread: allocated,
        });
        assert.strictEqual(fresh.id, allocated.id);
        assert.strictEqual(hostStarts, 1);
        assert.notStrictEqual(fresh.nativeThreadRef?.nativeId, "saved-session");
        const started = yield* fake.takeCall("session/start");
        assert.strictEqual(started.params.sessionId, fresh.nativeThreadRef?.nativeId);
        assert.strictEqual(fake.closeCount(), 0);
        yield* runtime.startTurn(yield* turnInput(fresh));
        const admitted = yield* fake.takeCall("turn/start");
        assert.strictEqual(admitted.params.reasoningEffort, "max");
        yield* fake.emit("turn/completed", { turnId: admitted.commandId, terminal: "completed" });
        yield* Stream.runDrain(
          runtime.events.pipe(Stream.takeUntil((event) => event.type === "turn.terminal")),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("replaces a host after a transport failure during native resume", () =>
    Effect.gen(function* () {
      const first = yield* makeFakeMuse();
      const replacement = yield* makeFakeMuse("replacement");
      const allocated = yield* preallocatedProviderThread();
      let hostStarts = 0;
      const adapter = yield* makeMuseAdapter({
        instanceId: INSTANCE_ID,
        settings: museSettings,
        environment: { PATH: "/fake/bin" },
        createHost: async () => (++hostStarts === 1 ? first.host : replacement.host),
      });
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: ProviderSessionId.make("transport-failure"),
        modelSelection: modelSelection(),
        runtimePolicy,
        initialNativeThreadId: "saved-session",
      });
      first.queueResponse("session/resume", new Error("connection failed"));
      const failed = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy,
          existingProviderThread: {
            ...allocated,
            nativeThreadRef: {
              driver: MUSE_PROVIDER,
              nativeId: "saved-session",
              strength: "strong",
            },
          },
        })
        .pipe(Effect.exit);
      assert.strictEqual(failed._tag, "Failure");
      yield* Effect.promise(() => first.host.exited);
      assert.strictEqual(first.closeCount(), 1);
      const fresh = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection(),
        runtimePolicy,
        existingProviderThread: allocated,
      });
      assert.strictEqual(hostStarts, 2);
      const started = yield* replacement.takeCall("session/start");
      assert.strictEqual(started.params.sessionId, fresh.nativeThreadRef?.nativeId);
      assert.strictEqual(replacement.closeCount(), 0);
      yield* runtime.startTurn(yield* turnInput(fresh));
      const admitted = yield* replacement.takeCall("turn/start");
      assert.strictEqual(admitted.params.sessionId, fresh.nativeThreadRef?.nativeId);
      assert.isFalse(first.calls.some((call) => call.method === "turn/start"));
      yield* replacement.emit("turn/completed", {
        turnId: admitted.commandId,
        terminal: "completed",
      });
      yield* Stream.runDrain(
        runtime.events.pipe(Stream.takeUntil((event) => event.type === "turn.terminal")),
      );
      assert.strictEqual(hostStarts, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "publishes host-global subscription usage and skips malformed updates without ending the turn",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const updates: ProviderUsageLimitsReport[] = [];
        const harness = yield* makeHarness(
          fake,
          INSTANCE_ID,
          undefined,
          undefined,
          undefined,
          runtimePolicy,
          {
            onUsageLimits: (update) =>
              Effect.sync(() => {
                updates.push(update);
              }),
          },
        );
        const { nativeId } = yield* startConversation(harness, fake);
        const usage = {
          // Override the fake's default: host-global notifications have no session id.
          sessionId: undefined,
          observedAtMs: Date.parse("2026-10-12T12:00:00Z"),
          tier: "pro",
          window: {
            usedPercent: 120,
            resetsAtMs: Date.parse("2026-10-12T16:00:00Z"),
            windowDurationMins: 300,
          },
          weekly: { usedPercent: 40, resetsAtMs: Date.parse("2026-10-19T12:00:00Z") },
        };
        yield* fake.emit("usage/changed", { ...usage, weekly: "malformed" });
        yield* fake.emit("usage/changed", usage);
        yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
        const terminal = yield* harness.takeEvent("turn.terminal");
        assert.strictEqual(terminal.status, "completed");
        assert.strictEqual(fake.closeCount(), 0);
        assert.deepStrictEqual(updates, [
          {
            checkedAt: "2026-10-12T12:00:00.000Z",
            complete: true,
            windows: [
              {
                id: "window",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                windowDurationMins: 300,
                resetsAt: "2026-10-12T16:00:00.000Z",
              },
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 40,
                windowDurationMins: 10080,
                resetsAt: "2026-10-19T12:00:00.000Z",
              },
            ],
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not offer a continuation for a redelivered start of a terminal report", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("session/contextUsage", { usedTokens: 10 });
      yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 10,
      );
      const input = yield* turnInput(harness.providerThread);
      yield* harness.runtime.startTurn({
        ...input,
        message: { ...input.message, createdBy: "agent", creationSource: "provider" },
      });
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* fake.emit("session/contextUsage", { usedTokens: 11 });
      yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 11,
      );
      assert.strictEqual(yield* Queue.size(offers), 0);
      yield* fake.emit("turn/started", { turnId: "report-2" });
      assert.strictEqual((yield* Queue.take(offers)).providerThreadId, harness.providerThread.id);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([undefined, "queued"])(
    "steers the running report before the queued user turn with disposition %s",
    (disposition) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("native", disposition);
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const harness = yield* makeHarness(
          fake,
          INSTANCE_ID,
          undefined,
          undefined,
          undefined,
          runtimePolicy,
          {
            continuationRequests: {
              offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
            },
          },
        );
        yield* fake.emit("turn/started", { turnId: "report-1" });
        yield* Queue.take(offers);
        const { nativeId, providerTurn } = yield* startConversation(harness, fake);
        const input = yield* turnInput(harness.providerThread);
        const steer = {
          threadId: THREAD_ID,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
          message: { ...input.message, text: "Focus on the parser" },
        };
        yield* harness.runtime.steerTurn!(steer);
        assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, "report-1");
        yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
        yield* fake.emit("turn/started", { turnId: nativeId });
        yield* fake.emit("item/started", {
          item: {
            itemId: "user-turn-response",
            turnId: nativeId,
            kind: "agentMessage",
            status: "inProgress",
            revision: 1,
            text: "Checking the parser",
          },
        });
        yield* harness.takeEvent("turn_item.updated");
        yield* harness.runtime.steerTurn!(steer);
        assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, nativeId);
        yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
        assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps joined workflow updates after the report completes", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("native", "queued");
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      const { nativeId } = yield* startConversation(harness, fake);
      const workflow = {
        itemId: "joined-workflow",
        turnId: "report-1",
        kind: "workflow",
        status: "inProgress",
        revision: 1,
        children: [],
      };
      yield* fake.emit("item/started", { turnId: "report-1", item: workflow });
      yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "joined-workflow",
      );
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/started", { turnId: nativeId });
      yield* fake.emit("item/completed", {
        turnId: "report-1",
        item: { ...workflow, status: "completed", revision: 2 },
      });
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "user-turn-barrier",
          turnId: nativeId,
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Continuing the user turn",
        },
      });
      yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "user-turn-barrier",
      );
      const latest = harness.allEvents
        .filter((event) => event.type === "turn_item.updated")
        .findLast((event) => event.turnItem.nativeItemRef?.nativeId === "joined-workflow");
      assert.strictEqual(latest?.turnItem.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["invalid_target", "already_terminal", "missing_run"])(
    "retargets steering after a stale target is rejected with %s",
    (reason) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const { nativeId, providerTurn } = yield* startConversation(harness, fake);
        const input = yield* turnInput(harness.providerThread);
        yield* fake.emit("turn/started", { turnId: "joined-1" });
        yield* fake.emit("item/started", {
          item: {
            itemId: "joined-response",
            turnId: "joined-1",
            kind: "agentMessage",
            status: "inProgress",
            revision: 1,
            text: "Reporting the workflow result",
          },
        });
        yield* harness.takeEvent("turn_item.updated");
        fake.queueResponse(
          "turn/steer",
          new MspError({
            code: -32030,
            message: `turn/steer rejected: ${reason}`,
            data: { kind: "commandRejected", reason },
          }),
        );
        yield* harness.runtime.steerTurn!({
          threadId: THREAD_ID,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
          message: input.message,
        });
        assert.deepStrictEqual(
          fake.calls
            .filter((call) => call.method === "turn/steer")
            .map((call) => call.params.expectedTurnId),
          ["joined-1", nativeId],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retargets to a new report observed while a stale steer is in flight", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("native", "queued");
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      const { providerTurn } = yield* startConversation(harness, fake);
      const input = yield* turnInput(harness.providerThread);
      const response = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/steer", response.promise);
      const steering = yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: providerTurn.id,
        message: input.message,
      }).pipe(Effect.exit, Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, "report-1");
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/started", { turnId: "report-2" });
      yield* fake.emit("item/started", {
        turnId: "report-2",
        item: {
          itemId: "report-2-barrier",
          turnId: "report-2",
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Reporting another workflow result",
        },
      });
      yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "report-2-barrier",
      );
      response.reject(
        new MspError({
          code: -32030,
          message: "turn/steer rejected: already_terminal",
          data: { kind: "commandRejected", reason: "already_terminal" },
        }),
      );
      const exit = yield* Fiber.join(steering);
      assert.strictEqual(exit._tag, "Success");
      assert.deepStrictEqual(
        fake.calls
          .filter((call) => call.method === "turn/steer")
          .map((call) => call.params.expectedTurnId),
        ["report-1", "report-2"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retries a previously queued candidate once it is observed running", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("native", "queued");
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      const { nativeId, providerTurn } = yield* startConversation(harness, fake);
      const input = yield* turnInput(harness.providerThread);
      fake.queueResponse(
        "turn/steer",
        new MspError({
          code: -32030,
          message: "turn/steer rejected: already_terminal",
          data: { kind: "commandRejected", reason: "already_terminal" },
        }),
      );
      const response = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/steer", response.promise);
      const steering = yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: providerTurn.id,
        message: input.message,
      }).pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, "report-1");
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, nativeId);
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/started", { turnId: nativeId });
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "queued-target-barrier",
          turnId: nativeId,
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Continuing the queued user turn",
        },
      });
      yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "queued-target-barrier",
      );
      response.reject(
        new MspError({
          code: -32030,
          message: "turn/steer rejected: invalid_target",
          data: { kind: "commandRejected", reason: "invalid_target" },
        }),
      );
      yield* Fiber.join(steering);
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, nativeId);
      assert.strictEqual(fake.calls.filter((call) => call.method === "turn/steer").length, 3);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "retries an old-host inferred-running queued turn after the real started observation",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        // Older hosts omit disposition, so the start ack initially implies a running turn.
        const { nativeId, providerTurn } = yield* startConversation(harness, fake);
        const input = yield* turnInput(harness.providerThread);
        const response = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("turn/steer", response.promise);
        const steering = yield* harness.runtime.steerTurn!({
          threadId: THREAD_ID,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
          message: input.message,
        }).pipe(Effect.exit, Effect.forkScoped);
        assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, nativeId);
        yield* fake.emit("turn/started", { turnId: "report-1" });
        yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
        yield* fake.emit("turn/started", { turnId: nativeId });
        yield* fake.emit("item/started", {
          turnId: nativeId,
          item: {
            itemId: "real-own-start-barrier",
            turnId: nativeId,
            kind: "agentMessage",
            status: "inProgress",
            revision: 1,
            text: "Starting the user turn",
          },
        });
        yield* harness.takeEvent(
          "turn_item.updated",
          (event) => event.turnItem.nativeItemRef?.nativeId === "real-own-start-barrier",
        );
        response.reject(
          new MspError({
            code: -32030,
            message: "turn/steer rejected: invalid_target",
            data: { kind: "commandRejected", reason: "invalid_target" },
          }),
        );
        const exit = yield* Fiber.join(steering);
        assert.strictEqual(exit._tag, "Success");
        assert.deepStrictEqual(
          fake.calls
            .filter((call) => call.method === "turn/steer")
            .map((call) => call.params.expectedTurnId),
          [nativeId, nativeId],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not resurrect a terminal joined turn after a delayed successful steer ack", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("native", "queued");
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      const { nativeId, providerTurn } = yield* startConversation(harness, fake);
      const input = yield* turnInput(harness.providerThread);
      const response = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/steer", response.promise);
      const steering = yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: providerTurn.id,
        message: input.message,
      }).pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, "report-1");
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/started", { turnId: "report-2" });
      yield* fake.emit("item/started", {
        turnId: "report-2",
        item: {
          itemId: "new-report-before-ack",
          turnId: "report-2",
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Reporting another workflow result",
        },
      });
      yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "new-report-before-ack",
      );
      response.resolve({ turnId: "report-1" });
      yield* Fiber.join(steering);
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
        })
        .pipe(Effect.exit, Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/unqueue")).params.turnId, nativeId);
      yield* fake.emit("turn/unqueued", { turnId: nativeId });
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-2");
      yield* fake.emit("turn/completed", { turnId: "report-2", terminal: "cancelled" });
      const exit = yield* Fiber.join(interrupt);
      assert.strictEqual(exit._tag, "Success");
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
      assert.deepStrictEqual(
        fake.calls
          .filter((call) => call.method === "turn/interrupt")
          .map((call) => call.params.turnId),
        ["report-2"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not retry steering after a transport failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { providerTurn } = yield* startConversation(harness, fake);
      const input = yield* turnInput(harness.providerThread);
      yield* fake.emit("turn/started", { turnId: "joined-1" });
      yield* fake.emit("item/started", {
        item: {
          itemId: "joined-response",
          turnId: "joined-1",
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Reporting the workflow result",
        },
      });
      yield* harness.takeEvent("turn_item.updated");
      fake.queueResponse("turn/steer", new Error("transport boom"));
      const exit = yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: providerTurn.id,
        message: input.message,
      }).pipe(Effect.exit);
      assert.strictEqual(exit._tag, "Failure");
      assert.deepStrictEqual(
        fake.calls
          .filter((call) => call.method === "turn/steer")
          .map((call) => call.params.expectedTurnId),
        ["joined-1"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("replays an already-completed wake without retaining a phantom live joined turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      yield* fake.emit("item/completed", {
        turnId: "report-1",
        item: {
          itemId: "held-report-message",
          turnId: "report-1",
          kind: "agentMessage",
          status: "completed",
          revision: 1,
          text: "The workflow finished",
        },
      });
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("session/contextUsage", { usedTokens: 10 });
      yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 10,
      );
      const { nativeId, providerTurn } = yield* startConversation(harness, fake);
      const replayed = yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "held-report-message",
      );
      assert.strictEqual(replayed.turnItem.providerTurnId, providerTurn.id);
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, nativeId);
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "cancelled" });
      yield* Fiber.join(interrupt);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
      assert.deepStrictEqual(
        fake.calls
          .filter((call) => call.method === "turn/interrupt")
          .map((call) => call.params.turnId),
        [nativeId],
      );
      assert.isFalse(fake.calls.some((call) => call.method === "turn/unqueue"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "does not revive terminal reports in liveJoined on replayed turn/started while Stop waits",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("native", "queued");
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const harness = yield* makeHarness(
          fake,
          INSTANCE_ID,
          undefined,
          undefined,
          undefined,
          runtimePolicy,
          {
            continuationRequests: {
              offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
            },
          },
        );
        yield* fake.emit("turn/started", { turnId: "report-1" });
        yield* Queue.take(offers);
        const { nativeId, providerTurn } = yield* startConversation(harness, fake);
        yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
        yield* fake.emit("turn/started", { turnId: "report-2" });
        yield* fake.emit("item/started", {
          turnId: "report-2",
          item: {
            itemId: "report-2-running-barrier",
            turnId: "report-2",
            kind: "agentMessage",
            status: "inProgress",
            revision: 1,
            text: "Reporting another workflow result",
          },
        });
        yield* harness.takeEvent(
          "turn_item.updated",
          (event) => event.turnItem.nativeItemRef?.nativeId === "report-2-running-barrier",
        );
        const stopping = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: providerTurn.id,
          })
          .pipe(Effect.exit, Effect.forkScoped);
        assert.strictEqual((yield* fake.takeCall("turn/unqueue")).params.turnId, nativeId);
        assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-2");
        yield* fake.emit("turn/unqueued", { turnId: nativeId });
        yield* fake.emit("item/started", {
          turnId: "report-2",
          item: {
            itemId: "before-replayed-start-barrier",
            turnId: "report-2",
            kind: "agentMessage",
            status: "inProgress",
            revision: 1,
            text: "Stopping the report",
          },
        });
        yield* harness.takeEvent(
          "turn_item.updated",
          (event) => event.turnItem.nativeItemRef?.nativeId === "before-replayed-start-barrier",
        );
        yield* fake.emit("turn/started", { turnId: "report-1" });
        yield* fake.emit("turn/completed", { turnId: "report-2", terminal: "cancelled" });
        yield* fake.emit("session/contextUsage", { usedTokens: 701 });
        yield* harness.takeEvent(
          "provider_thread.updated",
          (event) => event.providerThread.contextUsage?.usedTokens === 701,
        );
        assert.isTrue(
          harness.allEvents.some(
            (event) => event.type === "turn.terminal" && event.status === "interrupted",
          ),
        );
        assert.strictEqual((yield* Fiber.join(stopping))._tag, "Success");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("unqueues the user's turn before interrupting its running report", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("native", "queued");
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      const { nativeId, providerTurn } = yield* startConversation(harness, fake);
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      const first = yield* fake.takeCall();
      assert.strictEqual(first.method, "turn/unqueue");
      assert.strictEqual(first.params.turnId, nativeId);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-1");
      yield* fake.emit("turn/unqueued", { turnId: nativeId });
      yield* fake.emit("item/started", {
        turnId: "report-1",
        item: {
          itemId: "report-interrupt-barrier",
          turnId: "report-1",
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Stopping the report",
        },
      });
      yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "report-interrupt-barrier",
      );
      assert.isFalse(harness.allEvents.some((event) => event.type === "turn.terminal"));
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "cancelled" });
      yield* Fiber.join(interrupt);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
      assert.deepStrictEqual(
        fake.calls
          .filter((call) => ["turn/unqueue", "turn/interrupt"].includes(call.method))
          .map((call) => ({ method: call.method, turnId: call.params.turnId })),
        [
          { method: "turn/unqueue", turnId: nativeId },
          { method: "turn/interrupt", turnId: "report-1" },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports failure when the running report cannot be interrupted after unqueue", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("native", "queued");
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      const { nativeId, providerTurn } = yield* startConversation(harness, fake);
      fake.queueResponse(
        "turn/interrupt",
        new MspError({
          code: -32603,
          message: "interrupt failed",
          data: { kind: "internal" },
        }),
      );
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
        })
        .pipe(Effect.exit, Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/unqueue")).params.turnId, nativeId);
      yield* fake.emit("turn/unqueued", { turnId: nativeId });
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-1");
      const exit = yield* Fiber.join(interrupt);
      assert.strictEqual(exit._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("interrupts a new joined report that starts while unqueue admission is pending", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("native", "queued");
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Queue.take(offers);
      const { nativeId, providerTurn } = yield* startConversation(harness, fake);
      const response = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/unqueue", response.promise);
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
        })
        .pipe(Effect.exit, Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/unqueue")).params.turnId, nativeId);
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/started", { turnId: "report-2" });
      yield* fake.emit("turn/unqueued", { turnId: nativeId });
      yield* fake.emit("item/started", {
        turnId: "report-2",
        item: {
          itemId: "new-report-during-unqueue-barrier",
          turnId: "report-2",
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Reporting another workflow result",
        },
      });
      yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.nativeItemRef?.nativeId === "new-report-during-unqueue-barrier",
      );
      response.resolve({ turnId: nativeId });
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-2");
      yield* fake.emit("turn/completed", { turnId: "report-2", terminal: "cancelled" });
      const exit = yield* Fiber.join(interrupt);
      assert.strictEqual(exit._tag, "Success");
      assert.deepStrictEqual(
        fake.calls
          .filter((call) => call.method === "turn/interrupt")
          .map((call) => call.params.turnId),
        ["report-2"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "allows Stop to recover after a substantive interrupt failure with own already unqueued",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("native", "queued");
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const harness = yield* makeHarness(
          fake,
          INSTANCE_ID,
          undefined,
          undefined,
          undefined,
          runtimePolicy,
          {
            continuationRequests: {
              offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
            },
          },
        );
        yield* fake.emit("turn/started", { turnId: "report-1" });
        yield* Queue.take(offers);
        const { nativeId, providerTurn } = yield* startConversation(harness, fake);
        const response = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("turn/interrupt", response.promise);
        const args = {
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
        };
        const first = yield* harness.runtime
          .interruptTurn(args)
          .pipe(Effect.exit, Effect.forkScoped);
        assert.strictEqual((yield* fake.takeCall("turn/unqueue")).params.turnId, nativeId);
        assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-1");
        yield* fake.emit("turn/unqueued", { turnId: nativeId });
        yield* fake.emit("item/started", {
          turnId: "report-1",
          item: {
            itemId: "unqueued-before-interrupt-failure-barrier",
            turnId: "report-1",
            kind: "agentMessage",
            status: "inProgress",
            revision: 1,
            text: "Stopping the report",
          },
        });
        yield* harness.takeEvent(
          "turn_item.updated",
          (event) =>
            event.turnItem.nativeItemRef?.nativeId === "unqueued-before-interrupt-failure-barrier",
        );
        response.reject(
          new MspError({
            code: -32603,
            message: "internal interrupt failure",
            data: { kind: "internal" },
          }),
        );
        assert.strictEqual((yield* Fiber.join(first))._tag, "Failure");
        const second = yield* harness.runtime
          .interruptTurn(args)
          .pipe(Effect.exit, Effect.forkScoped);
        assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-1");
        yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "cancelled" });
        assert.strictEqual((yield* Fiber.join(second))._tag, "Success");
        assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
        assert.strictEqual(fake.calls.filter((call) => call.method === "turn/unqueue").length, 1);
        assert.deepStrictEqual(
          fake.calls
            .filter((call) => call.method === "turn/interrupt")
            .map((call) => call.params.turnId),
          ["report-1", "report-1"],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["internal", "transport", "protocol", "generic rejection"])(
    "preserves an unqueue failure before interrupting and permits Stop recovery: %s",
    (kind) =>
      Effect.gen(function* () {
        const { fake, harness, nativeId, providerTurn } = yield* startJoinedConversation();
        const error =
          kind === "internal"
            ? new MspError({ code: -32603, message: "unqueue failed", data: { kind: "internal" } })
            : kind === "generic rejection"
              ? new MspError({
                  code: -32030,
                  message: "unqueue rejected",
                  data: { kind: "commandRejected", reason: "unknown_reason" },
                })
              : kind === "protocol"
                ? new ProtocolError("unqueue answer malformed", "invalid frame")
                : new Error("unqueue answer uncertain");
        fake.queueResponse("turn/unqueue", error);
        const args = { providerThread: harness.providerThread, providerTurnId: providerTurn.id };
        const stopping = yield* harness.runtime.interruptTurn(args).pipe(Effect.forkScoped);
        assert.strictEqual((yield* fake.takeCall()).method, "turn/unqueue");
        const outcome = yield* Effect.raceFirst(
          Fiber.await(stopping).pipe(Effect.map((exit) => ({ kind: "settled", exit }) as const)),
          fake.takeCall().pipe(Effect.map((call) => ({ kind: "command", call }) as const)),
        );
        if (outcome.kind !== "settled")
          return assert.fail(`Stop issued ${outcome.call.method} after unqueue failed`);
        assert.strictEqual(outcome.exit._tag, "Failure");
        if (outcome.exit._tag === "Failure")
          assert.nestedPropertyVal(Cause.squash(outcome.exit.cause), "cause.payload", error);
        assert.isFalse(fake.calls.some((call) => call.method === "turn/interrupt"));
        assert.isFalse(harness.allEvents.some((event) => event.type === "turn.terminal"));
        if (kind === "transport") {
          yield* fake.emit("turn/unqueued", { turnId: nativeId });
          yield* fake.emit("session/contextUsage", { usedTokens: 222 });
          yield* harness.takeEvent(
            "provider_thread.updated",
            (event) => event.providerThread.contextUsage?.usedTokens === 222,
          );
        }
        const recovering = yield* harness.runtime.interruptTurn(args).pipe(Effect.forkScoped);
        if (kind !== "transport")
          assert.strictEqual((yield* fake.takeCall()).method, "turn/unqueue");
        assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, "report-1");
        yield* fake.emit("turn/unqueued", { turnId: nativeId });
        yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "cancelled" });
        yield* Fiber.join(recovering);
        assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
        assert.strictEqual(
          fake.calls.filter((call) => call.method === "turn/unqueue").length,
          kind === "transport" ? 1 : 2,
        );
        assert.deepStrictEqual(
          fake.calls
            .filter((call) => call.method === "turn/interrupt")
            .map((call) => call.params.turnId),
          ["report-1"],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("interrupts its now-running turn after an explicit stale unqueue refusal", () =>
    Effect.gen(function* () {
      const { fake, harness, nativeId, providerTurn } = yield* startJoinedConversation();
      const response = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/unqueue", response.promise);
      const stopping = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall()).method, "turn/unqueue");
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/started", { turnId: nativeId });
      yield* fake.emit("session/contextUsage", { usedTokens: 223 });
      yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 223,
      );
      response.reject(
        new MspError({
          code: -32030,
          message: "turn is already running",
          data: { kind: "commandRejected", reason: "invalid_target" },
        }),
      );
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, nativeId);
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "cancelled" });
      yield* Fiber.join(stopping);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
      assert.strictEqual(fake.calls.filter((call) => call.method === "turn/interrupt").length, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["invalid_target", "already_terminal", "missing_run"])(
    "does not retarget steering after host ownership ends: %s",
    (reason) =>
      Effect.gen(function* () {
        const { fake, harness, providerTurn, input } = yield* startJoinedConversation();
        const response = pendingPromise<Record<string, unknown>>();
        const closeGate = pendingPromise<void>();
        fake.holdClose(closeGate.promise);
        yield* Effect.addFinalizer(() => Effect.sync(() => closeGate.resolve()));
        fake.queueResponse("turn/steer", response.promise);
        const steering = yield* harness.runtime.steerTurn!({
          threadId: THREAD_ID,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
          message: input.message,
        }).pipe(Effect.exit, Effect.forkScoped);
        assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, "report-1");
        yield* fake.emit("view/gap", {});
        assert.strictEqual((yield* harness.takeEvent("turn.terminal")).threadDisposition, "broken");
        yield* Deferred.await(harness.eventsEnded);
        yield* Effect.promise(() => fake.closing);
        response.reject(
          new MspError({
            code: -32030,
            message: "stale target",
            data: { kind: "commandRejected", reason },
          }),
        );
        const exit = yield* Fiber.join(steering);
        assert.strictEqual(exit._tag, "Failure");
        assert.strictEqual(fake.calls.filter((call) => call.method === "turn/steer").length, 1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not send Stop commands after its host fails during unqueue", () =>
    Effect.gen(function* () {
      const { fake, harness, providerTurn } = yield* startJoinedConversation();
      const response = pendingPromise<Record<string, unknown>>();
      const closeGate = pendingPromise<void>();
      fake.holdClose(closeGate.promise);
      yield* Effect.addFinalizer(() => Effect.sync(() => closeGate.resolve()));
      fake.queueResponse("turn/unqueue", response.promise);
      const stopping = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId: providerTurn.id })
        .pipe(Effect.exit, Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall()).method, "turn/unqueue");
      yield* fake.emit("view/gap", {});
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).threadDisposition, "broken");
      yield* Deferred.await(harness.eventsEnded);
      yield* Effect.promise(() => fake.closing);
      response.reject(
        new MspError({
          code: -32030,
          message: "stale unqueue target",
          data: { kind: "commandRejected", reason: "invalid_target" },
        }),
      );
      assert.strictEqual((yield* Fiber.join(stopping))._tag, "Failure");
      assert.isFalse(fake.calls.some((call) => call.method === "turn/interrupt"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not steer after its host fails during image prompt preparation", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const reading = yield* Deferred.make<void>();
      const bytes = yield* Deferred.make<Uint8Array>();
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFile: (path) =>
            path.endsWith("steer-image")
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(bytes)))
              : fileSystem.readFile(path),
        }),
      );
      const { providerTurn } = yield* startConversation(harness, fake);
      const input = yield* turnInput(harness.providerThread);
      const steering = yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: providerTurn.id,
        message: {
          ...input.message,
          attachments: [
            {
              type: "image",
              id: "steer-image",
              name: "probe.png",
              mimeType: "image/png",
              sizeBytes: 1,
            },
          ],
        },
      }).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* fake.emit("view/gap", {});
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).threadDisposition, "broken");
      yield* Deferred.await(harness.eventsEnded);
      yield* Deferred.succeed(bytes, new Uint8Array([1]));
      assert.strictEqual((yield* Fiber.join(steering))._tag, "Failure");
      assert.isFalse(fake.calls.some((call) => call.method === "turn/steer"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["internal", "malformed", "wrong-turn", "generic rejection"])(
    "does not retarget a substantive steering result: %s",
    (kind) =>
      Effect.gen(function* () {
        const { fake, harness, providerTurn, input } = yield* startJoinedConversation();
        fake.queueResponse(
          "turn/steer",
          kind === "internal"
            ? new MspError({
                code: -32603,
                message: "internal",
                data: { kind: "internal", reason: "invalid_target" },
              })
            : kind === "generic rejection"
              ? new MspError({
                  code: -32030,
                  message: "unrecognized rejection",
                  data: { kind: "commandRejected", reason: "unknown_reason" },
                })
              : kind === "malformed"
                ? { turnId: null }
                : { turnId: "different-turn" },
        );
        const exit = yield* harness.runtime.steerTurn!({
          threadId: THREAD_ID,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: providerTurn.id,
          message: input.message,
        }).pipe(Effect.exit);
        assert.strictEqual(exit._tag, "Failure");
        assert.strictEqual(fake.calls.filter((call) => call.method === "turn/steer").length, 1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.each(["true", "false", "missing"] as const)(
    "preserves native compaction interruption with cleanup confirmation=%s",
    (confirmation) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        let nativeCloses = 0;
        let stops = 0;
        const fixture = String.raw`
          require('node:readline').createInterface({input:process.stdin}).on('line', line => {
            const frame = JSON.parse(line);
            if (frame.id === undefined) return;
            const result = frame.method === 'initialize'
              ? {schema:{version:1,fingerprint:'t3-compaction'},grantedCapabilities:[]}
              : frame.method === 'session/start'
                ? {session:{sessionId:frame.params.sessionId,modelId:'muse-spark-1.3-contributor',activeTurnId:null},history:{items:[]}}
                : frame.method === 'session/compact' ? {status:'accepted'} : {};
            process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,result})+'\n');
          });`;
        yield* Effect.gen(function* () {
          const harness = yield* makeHarness(
            fake,
            INSTANCE_ID,
            undefined,
            undefined,
            undefined,
            runtimePolicy,
            {
              createHost: (options) =>
                createMuseSdkHost(options, (input) => {
                  const native = spawnMspConnection(input);
                  const close = native.close.bind(native);
                  native.close = async () => {
                    const exit = await close();
                    nativeCloses++;
                    return exit;
                  };
                  return native;
                }),
            },
          );
          yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread));
          const running = yield* harness.takeEvent("provider_turn.updated");
          const result = yield* harness.runtime
            .interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: running.providerTurn.id,
            })
            .pipe(Effect.exit);
          const terminal = yield* harness.takeEvent("turn.terminal");
          assert.strictEqual(nativeCloses, 1);
          assert.strictEqual(stops, 1);
          assert.strictEqual(result._tag, "Success");
          assert.strictEqual(terminal.status, "interrupted");
          yield* Deferred.await(harness.eventsEnded);
          assert.strictEqual(
            harness.allEvents.filter((event) => event.type === "turn.terminal").length,
            1,
          );
        }).pipe(
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: () =>
              Effect.succeed({
                command: process.execPath,
                args: ["-e", fixture, "--"],
                unit: "t3code-native-compaction.scope",
              }),
            stop: () => Effect.sync(() => void stops++),
            ...(confirmation === "missing"
              ? {}
              : { confirmStopped: () => Effect.succeed(confirmation === "true") }),
          }),
        );
      }).pipe(Effect.provide(testLayer)),
  );
});
