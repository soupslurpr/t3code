import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunQuotaHold } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        ...(input.steer === undefined ? {} : { steer: input.steer }),
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

const quotaScheduler = Effect.fn("EffectWorker.test.quotaScheduler")(function* (
  driverName: "claudeAgent" | "codex" | "opencode",
) {
  const now = yield* DateTime.now;
  const at = (seconds: number) => DateTime.formatIso(DateTime.add(now, { seconds }));
  const instanceId = ProviderInstanceId.make(driverName);
  const driver = ProviderDriverKind.make(driverName);
  const provider: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: at(0),
    models: [
      {
        slug: "claude-opus",
        aliases: ["large"],
        name: "Opus",
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
  const instance: ProviderInstance = {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: instanceId },
    displayName: undefined,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      isAwaitingFirstCheck: Effect.succeed(true),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
      resolveMaintenance: () => Effect.die("unexpected maintenance"),
    },
    get orchestrationAdapter(): never {
      throw new Error("unexpected session");
    },
    get textGeneration(): never {
      throw new Error("unexpected text generation");
    },
  };
  const changes = yield* Queue.unbounded<[ServerProviderUsageLimits, Deferred.Deferred<void>]>();
  const publish = Effect.fn(function* (limits: ServerProviderUsageLimits) {
    const handled = yield* Deferred.make<void>();
    yield* Queue.offer(changes, [limits, handled]);
    yield* Deferred.await(handled);
  });
  const defaults = yield* Layer.build(
    Layer.merge(ProviderInstanceRegistry.layerEmpty, ProviderRegistry.layerEmpty),
  );
  const context = yield* Layer.build(DelegateLaunches.layer).pipe(
    Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      ...Context.get(defaults, ProviderInstanceRegistry.ProviderInstanceRegistry),
      getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
      listInstances: Effect.succeed([instance]),
    }),
    Effect.provideService(ProviderRegistry.ProviderRegistry, {
      ...Context.get(defaults, ProviderRegistry.ProviderRegistry),
      streamChanges: Stream.fromQueue(changes).pipe(
        Stream.flatMap(([usageLimits, handled]) =>
          Stream.concat(
            Stream.make([{ ...provider, usageLimits }]),
            Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain),
          ),
        ),
      ),
    }),
  );
  const launches = Context.get(context, DelegateLaunches.DelegateLaunches);
  const updates = yield* Queue.unbounded<OrchestrationV2RunQuotaHold | undefined>();
  const slot: DelegateLaunches.LaunchSlot = {
    capacity: 1,
    release: Effect.void,
    setQuotaHold: (hold) => Queue.offer(updates, hold).pipe(Effect.asVoid),
  };
  const limited = {
    id: TurnItemId.make("quota"),
    providerThreadId,
    startedAt: now,
    updatedAt: now,
    status: "failed",
    failure: {
      class: "usage_limit",
      code: null,
      message: "quota",
      retryable: false,
      resetAt: at(60),
    },
  } as const;
  return { instanceId, launches, publish, at, slot, updates, limited };
});

it.effect(
  "a fresh empty probe clears account and named allowances without shortening a retry or gateway hold",
  () =>
    Effect.gen(function* () {
      const { instanceId, launches, publish, at, slot, updates, limited } =
        yield* quotaScheduler("claudeAgent");
      const named = { model: "claude-opus", windowId: "seven_day_opus", resetAt: at(120) };
      yield* launches.observe(
        instanceId,
        {
          ...limited,
          status: "running",
          retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
        },
        {
          timedRetries: new Map(),
          model: named.model,
          modelCooldown: { ...named, accountResetAt: at(60) },
        },
      );
      yield* launches.observe(instanceId, limited, {
        timedRetries: new Map(),
        model: "gateway",
        modelCooldown: { model: "gateway", resetAt: at(180) },
      });
      const pending = yield* launches
        .acquire(instanceId, threadId, RunAttemptId.make("held"), slot, "large")
        .pipe(Effect.forkScoped);
      const scoped = { scope: "model", resetAt: at(120) };
      assert.deepEqual(yield* Queue.take(updates), scoped);
      const window = { id: named.windowId, kind: "weekly", usedPercent: 0, label: "Opus" } as const;
      const partial = applyUsageLimitsUpdate({
        previous: undefined,
        checkedAt: at(3),
        update: { windows: [window] },
      });
      assert.isDefined(partial);
      for (const report of [
        { checkedAt: at(0), windows: [] },
        { checkedAt: at(1), windows: [], unavailable: { reason: "probeFailed" } },
        { checkedAt: at(2), windows: [], unavailable: { reason: "unsupported" } },
        { checkedAt: at(2), windows: [], needsUsageAccess: true },
        partial,
      ] as const) {
        yield* publish(report);
        assert.deepEqual(yield* launches.quotaHoldFor(instanceId, "large"), scoped);
        assert.deepEqual(yield* launches.quotaHoldFor(instanceId), {
          scope: "account",
          resetAt: at(60),
        });
      }
      const account = { ...window, id: "seven_day", usedPercent: 100, resetsAt: at(60) };
      yield* publish({ checkedAt: at(4), windows: [account] });
      assert.deepEqual(yield* Queue.take(updates), { scope: "account", resetAt: at(60) });
      yield* publish({
        checkedAt: at(5),
        windows: [account, { ...window, usedPercent: 100, resetsAt: at(150) }],
      });
      assert.deepEqual(yield* Queue.take(updates), { scope: "model", resetAt: at(150) });
      yield* publish({ checkedAt: at(6), windows: [] });
      assert.isUndefined(yield* Queue.take(updates));
      assert.isUndefined(yield* launches.quotaHoldFor(instanceId, "large"));
      assert.deepEqual(yield* launches.quotaHoldFor(instanceId, "gateway"), {
        scope: "model",
        resetAt: at(180),
      });
      yield* TestClock.adjust(9_999);
      assert.isUndefined(pending.pollUnsafe());
      yield* TestClock.adjust(1);
      assert.isTrue(yield* (yield* Fiber.join(pending)).valid);
      assert.equal(yield* Queue.size(updates), 0);
    }),
);

it.effect(
  "a pending startup probe is hidden and a slow hold write leaves other accounts free",
  () =>
    Effect.gen(function* () {
      const { instanceId, launches, publish, at, slot, updates, limited } =
        yield* quotaScheduler("claudeAgent");
      yield* launches.observe(instanceId, {
        model: "claude-opus",
        updatedAt: limited.updatedAt,
        resetAt: at(60),
      });
      assert.deepEqual(yield* launches.quotaBlocks, [[instanceId, null]]);
      assert.isUndefined(yield* launches.quotaHoldFor(instanceId));
      yield* publish({ checkedAt: at(1), windows: [] });
      assert.deepEqual(yield* launches.quotaBlocks, []);
      const written = yield* Deferred.make<void>();
      const grant = yield* launches.acquire(instanceId, threadId, RunAttemptId.make("retry"), {
        ...slot,
        setQuotaHold: (hold) =>
          Queue.offer(updates, hold).pipe(
            Effect.andThen(hold ? Deferred.await(written) : Effect.void),
          ),
      });
      assert.equal(yield* Queue.size(updates), 0);
      yield* launches.observe(instanceId, limited);
      assert.isFalse(yield* grant.valid);
      const retried = yield* grant.retry.pipe(Effect.forkScoped);
      assert.deepEqual(yield* Queue.take(updates), { scope: "account", resetAt: at(60) });
      yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(Effect.scoped);
      yield* TestClock.adjust("1 minute");
      yield* Deferred.succeed(written, undefined);
      yield* Fiber.join(retried);
      assert.isUndefined(yield* Queue.take(updates));
      assert.isUndefined(yield* launches.quotaHoldFor(instanceId));
      assert.isTrue(yield* grant.valid);
    }),
);

it.effect("an unchanged session tick cannot clear a newer Claude Opus hold", () =>
  Effect.gen(function* () {
    const { instanceId, launches, publish, at, limited } = yield* quotaScheduler("claudeAgent");
    const session = {
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 20,
    } as const;
    const probe = { checkedAt: at(0), windows: [session] };
    yield* publish(probe);
    yield* TestClock.adjust("1 second");
    const model = "claude-opus";
    yield* launches.observe(
      instanceId,
      { ...limited, updatedAt: yield* DateTime.now },
      {
        model,
        timedRetries: new Map(),
        modelCooldown: { model, windowId: "seven_day_opus", resetAt: at(120) },
      },
    );
    yield* TestClock.adjust("1 minute");
    const tick = applyUsageLimitsUpdate({
      previous: probe,
      update: { windows: [session] },
      checkedAt: at(61),
    });
    assert.isDefined(tick);
    yield* publish(tick);
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, model), {
      scope: "model",
      resetAt: at(120),
    });
    yield* publish({ ...probe, checkedAt: at(62) });
    assert.isUndefined(yield* launches.quotaHoldFor(instanceId, model));
  }),
);

function claudeProbe(
  checkedAt: string,
  rate_limits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>,
) {
  return claudeUsageResponseToLimits({
    checkedAt,
    response: { rate_limits_available: true, rate_limits },
  }).limits;
}

it.effect(
  "an incomplete Claude probe can extend an account hold but cannot release a parked start",
  () =>
    Effect.gen(function* () {
      const { instanceId, launches, publish, at, limited, slot, updates } =
        yield* quotaScheduler("claudeAgent");
      const model = "claude-opus";
      yield* launches.observe(instanceId, limited, {
        model,
        timedRetries: new Map(),
        modelCooldown: {
          model,
          windowId: "seven_day_opus",
          resetAt: at(180),
          accountResetAt: at(60),
        },
      });
      const pending = yield* launches
        .acquire(instanceId, threadId, RunAttemptId.make("account"), slot)
        .pipe(Effect.forkScoped);
      const initial = { scope: "account", resetAt: at(60) };
      assert.deepEqual(yield* Queue.take(updates), initial);
      const unknown = { utilization: null, resets_at: at(180) };
      yield* publish(claudeProbe(at(1), { five_hour: unknown, model_scoped: [] }));
      assert.deepEqual(yield* launches.quotaHoldFor(instanceId), initial);
      assert.deepEqual(yield* launches.quotaHoldFor(instanceId, model), initial);
      yield* publish(
        claudeProbe(at(2), {
          five_hour: unknown,
          seven_day: { utilization: 100, resets_at: at(120) },
        }),
      );
      const extended = { scope: "account", resetAt: at(120) };
      assert.deepEqual(yield* Queue.take(updates), extended);
      yield* publish(
        claudeProbe(at(3), {
          five_hour: { utilization: 10, resets_at: at(90) },
          seven_day: unknown,
        }),
      );
      assert.deepEqual(yield* launches.quotaHoldFor(instanceId), extended);
      assert.isUndefined(pending.pollUnsafe());
      yield* publish(claudeProbe(at(4), { five_hour: null, seven_day: null }));
      assert.isUndefined(yield* Queue.take(updates));
      assert.isTrue(yield* (yield* Fiber.join(pending)).valid);
    }),
);

it.effect("a Claude probe releases only the model allowances it can account for", () =>
  Effect.gen(function* () {
    const { instanceId, launches, publish, at, limited } = yield* quotaScheduler("claudeAgent");
    const opus = "claude-opus";
    const fable = "claude-fable";
    for (const [model, windowId] of [
      [opus, "seven_day_opus"],
      [fable, "seven_day_overage_included"],
      ["gateway", undefined],
    ] as const) {
      yield* launches.observe(instanceId, limited, {
        model,
        timedRetries: new Map(),
        modelCooldown: { model, windowId, resetAt: at(120) },
      });
    }
    const probe = (
      seconds: number,
      rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>,
    ) =>
      claudeProbe(at(seconds), { five_hour: { utilization: 30, resets_at: null }, ...rateLimits });
    const held = { scope: "model", resetAt: at(120) };
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, fable), held);
    const tick = applyUsageLimitsUpdate({
      previous: probe(1, { seven_day_opus: { utilization: 100, resets_at: at(180) } }),
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 31 }],
      },
      checkedAt: at(2),
    });
    assert.isDefined(tick);
    yield* publish(tick);
    const extended = { scope: "model", resetAt: at(180) };
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, opus), extended);
    yield* publish(probe(3, {}));
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, opus), extended);
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, fable), held);
    yield* publish(
      probe(4, {
        model_scoped: [{ display_name: "Fable", utilization: null, resets_at: null }],
      }),
    );
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, opus), extended);
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, fable), held);
    yield* publish(
      probe(5, {
        seven_day_opus: null,
        model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: at(180) }],
      }),
    );
    assert.isUndefined(yield* launches.quotaHoldFor(instanceId, opus));
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, fable), extended);
    yield* publish(probe(6, { model_scoped: [] }));
    assert.isUndefined(yield* launches.quotaHoldFor(instanceId, fable));
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, "gateway"), held);
  }),
);

it.effect("a Spark-only probe preserves a Codex account hold until a main allowance probe", () =>
  Effect.gen(function* () {
    const { instanceId, launches, publish, at, limited } = yield* quotaScheduler("codex");
    yield* launches.observe(instanceId, limited);
    const spark = { limitId: "codex_bengalfox", primary: { usedPercent: 10 } };
    yield* publish(
      codexRateLimitsToLimits({
        checkedAt: at(1),
        snapshot: spark,
        rateLimitsByLimitId: { codex_bengalfox: spark },
      }),
    );
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId), {
      scope: "account",
      resetAt: at(60),
    });
    yield* publish(
      codexRateLimitsToLimits({
        checkedAt: at(2),
        snapshot: { limitId: "codex", primary: null, secondary: null },
      }),
    );
    assert.isUndefined(yield* launches.quotaHoldFor(instanceId));
  }),
);

it.effect("an unrelated OpenCode upstream's filtered empty pool cannot clear a Go hold", () =>
  Effect.gen(function* () {
    const { instanceId, launches, publish, at, limited } = yield* quotaScheduler("opencode");
    const model = "opencode-go/default";
    yield* launches.observe(instanceId, limited, { model, timedRetries: new Map() });
    yield* publish({
      checkedAt: at(1),
      windows: [
        { id: "other", kind: "weekly", label: "Other", usedPercent: 0, providerIds: ["other"] },
      ],
    });
    assert.deepEqual(yield* launches.quotaHoldFor(instanceId, model), {
      scope: "account",
      resetAt: at(60),
    });
    yield* publish({ checkedAt: at(2), credentialFingerprint: "workspace:current", windows: [] });
    assert.isUndefined(yield* launches.quotaHoldFor(instanceId, model));
  }),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: null }),
                }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);
