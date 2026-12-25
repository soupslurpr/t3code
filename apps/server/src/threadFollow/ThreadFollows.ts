/** Lets a thread follow others and wakes it with one notice when they finish a turn. */
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Follows from "../persistence/ThreadFollows.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";

/** For what no event announces, such as a provider that is off or a restart still to continue. */
const RECHECK_MS = 30_000;

export class ThreadFollows extends Context.Service<
  ThreadFollows,
  {
    readonly follow: (input: {
      readonly follower: ThreadId;
      readonly target: ThreadId;
    }) => Effect.Effect<Follows.FollowOutcome, SqlError.SqlError>;
    readonly unfollow: (input: {
      readonly follower: ThreadId;
      /** Omit to unfollow every thread. */
      readonly target?: ThreadId;
    }) => Effect.Effect<ReadonlyArray<ThreadId>, SqlError.SqlError>;
    /** Oldest first. */
    readonly list: (
      follower: ThreadId,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly threadId: ThreadId; readonly followedAt: string }>,
      SqlError.SqlError
    >;
    /** Sends every notice that is due. Returns when to look again, unless something changes first. */
    readonly deliver: Effect.Effect<number, SqlError.SqlError>;
  }
>()("t3/threadFollow/ThreadFollows") {}

/** Interruption still ends the caller. */
const catchFailure =
  <B, E2, R2>(recover: (cause: Cause.Cause<unknown>) => Effect.Effect<B, E2, R2>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, E2, R | R2> =>
    Effect.catchCause(effect, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : recover(cause),
    );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const retryAt = new Map<ThreadId, number>();

  const noticeText = ({ finishes, follow }: Follows.DueNotice) =>
    [
      "Threads you follow finished a turn:",
      ...finishes.map(
        ({ threadId, title, status }) =>
          `- ${formatThreadLink({ environmentId, threadId }, title)}: ${status}`,
      ),
      "Read one with t3_thread_read. unfollow_thread stops these messages.",
      ...(follow.rounds < Follows.PROMPT_ROUNDS
        ? []
        : [
            `Nobody has asked for anything new in a while, so the next ones can take up to ${Follows.LATER_GAPS_MINUTES.at(-1)} minutes.`,
          ]),
    ].join("\n");

  const send = Effect.fn("ThreadFollows.send")(function* (
    follower: ThreadId,
    sequence: number,
    notice: Follows.DueNotice,
  ) {
    const { finishes, follow } = notice;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: Follows.noticeCommandId(sequence, yield* random.uuidV7()),
      threadId: follower,
      messageId: MessageId.make(`message:follow-notice:${yield* random.uuidV7()}`),
      text: noticeText(notice),
      notification: {
        source: { kind: "system" },
        threads: finishes.map(({ threadId, title }) => ({ threadId, title })),
        outcome: finishes.every(({ status }) => status === "completed") ? "completed" : "updated",
        summary:
          finishes.length === 1
            ? `Followed thread ${finishes[0]!.status}`
            : `${finishes.length} followed threads finished`,
        follow,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const tell = Effect.fn("ThreadFollows.tell")(function* (follower: ThreadId) {
    const now = yield* Clock.currentTimeMillis;
    // Read first, so that anything happening from here on holds the notice back.
    const sequence = yield* Follows.readLatestSequence(sql, follower);
    if (!(yield* Follows.isIdle(sql, follower))) return now + RECHECK_MS;
    yield* Follows.forgetTold(sql, follower);
    // Whatever ends the pause is an event.
    if ((yield* Follows.heldSince(sql, follower)) !== null) return Infinity;
    const again = retryAt.get(follower) ?? now;
    if (again > now) return again;
    const { notice, dueAt, continuing } = yield* Follows.readDueNotice(sql, follower);
    const recheck = continuing ? now + RECHECK_MS : Infinity;
    if (notice === null) return recheck;
    if (dueAt > now) return Math.min(dueAt, recheck);
    const failed = Effect.sync(() => {
      retryAt.set(follower, now + RECHECK_MS);
      return now + RECHECK_MS;
    });
    return yield* send(follower, sequence, notice).pipe(
      Effect.map(() => {
        retryAt.delete(follower);
        return recheck;
      }),
      // It waits for the project to turn the thread's provider back on.
      Effect.catchTags({ ThreadManagementProviderInstanceDisabledError: () => failed }),
      catchFailure((cause) =>
        Effect.logWarning("Could not send a follow notice", { threadId: follower, cause }).pipe(
          Effect.andThen(failed),
        ),
      ),
    );
  });

  const deliver = Effect.gen(function* () {
    let next = Infinity;
    for (const follower of yield* Follows.readFollowersToTell(sql)) {
      const again = yield* tell(follower).pipe(
        catchFailure((cause) =>
          Effect.logWarning("Could not check a thread's follows", {
            threadId: follower,
            cause,
          }).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((now) => now + RECHECK_MS),
          ),
        ),
      );
      next = Math.min(next, again);
    }
    yield* Follows.cleanUp(sql);
    return next;
  });

  return ThreadFollows.of({
    follow: Effect.fn("ThreadFollows.follow")((input) => Follows.follow(sql, input)),
    unfollow: Effect.fn("ThreadFollows.unfollow")((input) => Follows.unfollow(sql, input)),
    list: (follower) => Follows.listFollowed(sql, follower),
    deliver,
  });
});

export const layer = Layer.effect(ThreadFollows, make);

/** Finished turns within one scheduler tick share a notice. */
export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const follows = yield* ThreadFollows;
    const engine = yield* Orchestrator.OrchestratorV2;
    const scheduler = yield* Scheduler.Scheduler;
    const due = DueHint.make();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
        event.type.startsWith("thread.") ||
        event.type.startsWith("run.") ||
        // A request that joins a running turn can end the pause of the thread's subagents.
        (event.type === "turn-item.updated" && event.payload.type === "user_message")
          ? due.invalidate
          : Effect.void,
      ),
    );
    yield* scheduler.register(
      "thread-follows",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (yield* due.isIdle(now)) return;
        const version = yield* due.version;
        yield* due.record(version, yield* follows.deliver, now);
      }),
    );
  }),
);
