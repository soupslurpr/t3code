/**
 * Which threads follow which, and the finished turns their followers have not been told about.
 * A turn that only read a notice passes on the turns that led to it, and each thread passes one on
 * once. Nothing says what led to other automatic turns, so a follower that hears of nothing newly
 * asked for is told less and less often. That slows any loop, whatever keeps it going.
 */
import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2FollowNotice,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2StoredEvent,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import { MAX_FOLLOWED_THREADS } from "@t3tools/contracts/threadFollow";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

const UNFINISHED = ["queued", "preparing", "starting", "running", "waiting"] as const;
const isUnfinished = (status: OrchestrationV2RunStatus) =>
  UNFINISHED.some((unfinished) => unfinished === status);

/** This many notices in a row come right away without news of anything newly asked for. */
export const PROMPT_ROUNDS = 10;
/** The least time between those that follow. The last one stays. */
export const LATER_GAPS_MINUTES = [5, 10, 15] as const;

/** A notice passes on at most this many turns, so that a long pause doesn't make a huge message. */
export const MAX_ORIGINS = 200;

/** One parameter, however many there are. SQLite takes a limited number of those. */
const encodeRunIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeFollowNotice = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2FollowNotice),
);

const recordFinishes = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ended: ReadonlyMap<RunId, OrchestrationV2Run>,
  updates: ReadonlyArray<OrchestrationV2Run>,
) {
  // A stored run is updated again after it ends, and an imported one arrives already ended.
  const stored = yield* sql<{ readonly run_id: RunId }>`
    SELECT run_id FROM orchestration_v2_projection_runs
    WHERE run_id IN ${sql.in([...ended.keys()])} AND status IN ${sql.in(UNFINISHED)}
  `;
  const unfinished = new Set([
    ...stored.map((row) => row.run_id),
    ...updates.flatMap((run) => (isUnfinished(run.status) ? [run.id] : [])),
  ]);
  for (const run of ended.values()) {
    if (!unfinished.has(run.id)) continue;
    // A thread that delegated this run gets its result anyway. Only follow-up tasks name their task
    // on the run; the first one is the child thread's own.
    yield* sql`
      INSERT OR IGNORE INTO thread_follow_finishes (follower_thread_id, target_thread_id, run_id)
      SELECT follow.follower_thread_id, follow.target_thread_id, ${run.id}
      FROM thread_follows follow
      WHERE follow.target_thread_id = ${run.threadId} AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads child
        LEFT JOIN orchestration_v2_projection_subagents task
          ON task.subagent_id = json_extract(child.payload_json, '$.forkedFrom.nodeId')
        WHERE child.thread_id = follow.target_thread_id
          AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(child.payload_json, '$.lineage.parentThreadId')
            = follow.follower_thread_id
          AND (${run.delegatedTaskId === undefined ? 0 : 1} OR (
            task.subagent_id IS NOT NULL AND (
              json_extract(task.payload_json, '$.result') IS NULL
              OR json_extract(task.payload_json, '$.cancelledRunId') = ${run.id}
            )
          ))
      )
    `;
  }
});

/**
 * Records finished turns, and ends the follows of deleted and restored threads. Call before
 * projecting `storedEvents`, in the same transaction.
 */
export const recordEvents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const updates = storedEvents.flatMap(({ event }) =>
    event.type === "run.created" || event.type === "run.updated" ? [event.payload] : [],
  );
  const ended = new Map<RunId, OrchestrationV2Run>();
  for (const run of updates) {
    const neverRan = run.status === "cancelled" && run.startedAt === null;
    if (!isUnfinished(run.status) && run.status !== "rolled_back" && !neverRan)
      ended.set(run.id, run);
  }
  if (ended.size > 0) yield* recordFinishes(sql, ended, updates);
  for (const { event } of storedEvents) {
    // Restoring an archived thread doesn't bring its follows back.
    if (event.type !== "thread.deleted" && event.type !== "thread.unarchived") continue;
    yield* sql`
      DELETE FROM thread_follows
      WHERE follower_thread_id = ${event.threadId} OR target_thread_id = ${event.threadId}
    `;
  }
});

/** A thread that can still run here: not deleted, archived or moved to another environment. */
const liveThread = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql`
  SELECT 1 FROM orchestration_v2_projection_threads
  WHERE thread_id = ${threadId} AND deleted_at IS NULL AND archived_at IS NULL
    AND json_extract(payload_json, '$.handoff.state') IS NOT 'departed'
`;

export type FollowOutcome = "following" | "limit_reached" | "target_unavailable";

export const follow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: { readonly follower: ThreadId; readonly target: ThreadId },
) {
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* (): Effect.fn.Return<FollowOutcome, SqlError.SqlError> {
      const existing = yield* sql`
        SELECT 1 FROM thread_follows
        WHERE follower_thread_id = ${input.follower} AND target_thread_id = ${input.target}
      `;
      if (existing.length > 0) return "following";
      if ((yield* liveThread(sql, input.target)).length === 0) return "target_unavailable";
      const [followed] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM thread_follows WHERE follower_thread_id = ${input.follower}
      `;
      if (followed !== undefined && followed.count >= MAX_FOLLOWED_THREADS) return "limit_reached";
      yield* sql`
        INSERT INTO thread_follows (follower_thread_id, target_thread_id, created_at)
        VALUES (${input.follower}, ${input.target}, ${createdAt})
      `;
      return "following";
    }),
  );
});

export const listFollowed = (sql: SqlClient.SqlClient, follower: ThreadId) =>
  sql<{ readonly threadId: ThreadId; readonly followedAt: string }>`
    SELECT target_thread_id AS "threadId", created_at AS "followedAt" FROM thread_follows
    WHERE follower_thread_id = ${follower}
    ORDER BY created_at, target_thread_id
  `;

/** Returns the threads that were followed. */
export const unfollow = (
  sql: SqlClient.SqlClient,
  input: { readonly follower: ThreadId; readonly target?: ThreadId },
) =>
  sql<{ readonly threadId: ThreadId }>`
    DELETE FROM thread_follows WHERE follower_thread_id = ${input.follower}
      AND ${input.target === undefined ? sql`1` : sql`target_thread_id = ${input.target}`}
    RETURNING target_thread_id AS "threadId"
  `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));

/** Drops the follows of deleted, archived and moved threads, once their last finish is told. */
export const cleanUp = (sql: SqlClient.SqlClient) => sql`
  WITH gone(thread_id) AS (
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE thread_id IN (
        SELECT follower_thread_id FROM thread_follows UNION
        SELECT target_thread_id FROM thread_follows
      )
      AND (
        deleted_at IS NOT NULL OR archived_at IS NOT NULL
        OR json_extract(payload_json, '$.handoff.state') = 'departed'
      )
  )
  DELETE FROM thread_follows AS follow
  WHERE follower_thread_id IN (SELECT thread_id FROM gone) OR (
    target_thread_id IN (SELECT thread_id FROM gone)
    -- Archiving can be what ends the run.
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs run
      WHERE run.thread_id = follow.target_thread_id AND run.status IN ${sql.in(UNFINISHED)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM thread_follow_finishes finish
      WHERE finish.follower_thread_id = follow.follower_thread_id
        AND finish.target_thread_id = follow.target_thread_id
    )
  )
`;

export const readFollowersToTell = (sql: SqlClient.SqlClient) =>
  sql<{ readonly threadId: ThreadId }>`
    SELECT DISTINCT follower_thread_id AS "threadId" FROM thread_follow_finishes
  `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));

/** The retry of a failed continuation is stored just after the failure. */
const RETRY_GRACE_MS = 10_000;

/** Whether a restart, or a retry after one, is still to continue the thread's work. */
const awaitsContinuation = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const retryable = DateTime.subtract(yield* DateTime.now, { milliseconds: RETRY_GRACE_MS });
  const rows = yield* sql`
    SELECT 1 FROM orchestration_v2_effect_outbox
    WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
      AND effect_type = 'provider-runtime.continue'
    UNION ALL
    SELECT 1 FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND status = 'failed'
      AND completed_at > ${DateTime.formatIso(retryable)}
      AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
    LIMIT 1
  `;
  return rows.length > 0;
});

/**
 * Whether resuming `run` does more than go on in the thread's conversation: it asks for the same
 * result as data, sends a message that the provider never read, or goes on in a schedule's own
 * session. Not for a turn that a notice started, because the next notice does the same.
 */
const resumeAddsMore = (sql: SqlClient.SqlClient) => sql`(
  EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages message
    WHERE message.message_id = json_extract(run.payload_json, '$.userMessageId')
      AND json_extract(message.payload_json, '$.notification.follow') IS NULL
  ) AND (
    json_extract(run.payload_json, '$.outputSchema') IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_run_attempts attempt
      JOIN orchestration_v2_projection_provider_turns turn
        ON turn.run_attempt_id = attempt.attempt_id
      WHERE attempt.run_id = run.run_id
        AND json_extract(turn.payload_json, '$.promptDropped') IS NOT 1
        -- Someone who restarts a turn with a message replaces what it asked.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts later
          WHERE later.run_id = attempt.run_id AND later.attempt_ordinal > attempt.attempt_ordinal
            AND json_extract(later.payload_json, '$.reason') = 'steering_restart'
        )
    ) OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads session
      JOIN orchestration_v2_projection_runs first
        ON first.thread_id = run.thread_id AND first.ordinal = session.first_run_ordinal
      WHERE session.provider_thread_id = json_extract(run.payload_json, '$.providerThreadId')
        AND json_extract(first.payload_json, '$.freshContext') = 1
        -- As in scheduledRunTaskId: what started it, not a message that joined or replaced that.
        AND (
          SELECT json_extract(payload_json, '$.scheduledTaskId')
          FROM orchestration_v2_projection_turn_items
          WHERE run_id = first.run_id AND type = 'user_message'
            AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
          ORDER BY ordinal LIMIT 1
        ) IS NOT NULL
    )
  )
)`;

/**
 * Whether a message may start a turn of this thread: nothing is running, queued or still to be
 * continued. A turn that goes ahead of a continuation or an answer replaces it.
 */
export const isIdle = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  const rows = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_threads thread
    WHERE thread_id = ${threadId} AND deleted_at IS NULL AND archived_at IS NULL
      AND COALESCE(json_extract(payload_json, '$.handoff.state'), 'failed') = 'failed'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = thread.thread_id AND run.status IN ${sql.in(UNFINISHED)}
      )
      -- A restart ended its last turn at a question, and the answer is to continue it.
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests request
        JOIN orchestration_v2_projection_nodes node ON node.node_id = request.node_id
        JOIN orchestration_v2_projection_runs run ON run.run_id = node.run_id
        WHERE request.thread_id = thread.thread_id AND request.status = 'pending'
          AND request.kind = 'user_input' AND run.status = 'cancelled'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs later
            WHERE later.thread_id = run.thread_id AND later.ordinal > run.ordinal
              AND later.status <> 'cancelled'
          )
      )
      -- Its last turn can still be resumed, but only until another one runs.
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        -- As in latestRootProviderFailure: what ended the turn, not a subagent or an earlier try.
        LEFT JOIN orchestration_v2_projection_turn_items error ON error.turn_item_id = (
          SELECT turn_item_id FROM orchestration_v2_projection_turn_items
          WHERE thread_id = run.thread_id AND run_id = run.run_id AND run.status = 'failed'
            AND type = 'error' AND status = 'failed'
            AND node_id IS json_extract(run.payload_json, '$.rootNodeId')
          ORDER BY updated_at DESC, ordinal DESC, turn_item_id DESC LIMIT 1
        )
        WHERE run.run_id = (
            SELECT run_id FROM orchestration_v2_projection_runs
            WHERE thread_id = thread.thread_id AND status <> 'queued'
              AND NOT (
                status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL
              )
            ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC, run_id DESC
            LIMIT 1
          )
          AND (
            json_extract(error.payload_json, '$.failure.code') = ${WORKSPACE_MISSING_ERROR_CODE}
            OR json_extract(error.payload_json, '$.failure.class') = 'usage_limit' AND (
              -- T3 Code goes on by itself, unless the thread switched to another provider.
              run.provider_instance_id = thread.provider_instance_id OR ${resumeAddsMore(sql)}
            )
            OR run.status = 'interrupted' AND ${resumeAddsMore(sql)}
          )
      )
  `;
  return rows.length > 0 && !(yield* awaitsContinuation(sql, threadId));
});

/**
 * A message from a person, an agent or a workflow step, not one that T3 Code sent by itself. Resume
 * is a person's, though stored as a notification. Only workflow steps are the system's without one.
 */
const isRequest = (sql: SqlClient.SqlClient) => sql`(
  json_extract(message.payload_json, '$.createdBy') = 'user' OR (
    json_extract(message.payload_json, '$.notification') IS NULL AND (
      json_extract(message.payload_json, '$.creationSource') <> 'server'
      OR json_extract(message.payload_json, '$.createdBy') = 'system'
    )
  )
)`;

/** Leaves out what an agent may have set off itself: its scheduled prompts and answers to questions. */
const isNewRequest = (sql: SqlClient.SqlClient) => sql`(
  ${isRequest(sql)} AND (
    json_extract(message.payload_json, '$.creationSource') IN ('web', 'mobile') OR (
      message.message_id NOT LIKE 'async-answer:%'
      AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
    )
  )
)`;

const latest = (...times: ReadonlyArray<string | null>) =>
  times.reduce((left, right) => ((right ?? "") > (left ?? "") ? right : left), null);

/**
 * When the thread was stopped, settled by hand, archived or moved away, if that still keeps it
 * quiet. Settling does until it reopens, and Stop until a turn that somebody asked for. All cover
 * its subagents too, except one that a person or an unrelated agent asked for something since.
 */
export const heldSince = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.fn.Return<string | null, SqlError.SqlError> {
  const [thread] = yield* sql<{
    readonly parentId: ThreadId | null;
    readonly stopped: string | null;
    readonly settled: string | null;
    readonly gone: string | null;
    readonly asked: string | null;
    readonly askedByOthers: string | null;
  }>`
    WITH thread AS (
      SELECT thread_id, archived_at AS archived,
        json_extract(payload_json, '$.handoff.state') AS handoff,
        json_extract(payload_json, '$.settledOverride') AS settled,
        CASE json_extract(payload_json, '$.lineage.relationshipToParent') WHEN 'subagent'
          THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent_id
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    ),
    asked AS (
      SELECT json_extract(run.payload_json, '$.startedAt') AS started,
        -- Later when the message joined a turn that was already running.
        MAX(
          json_extract(run.payload_json, '$.startedAt'),
          json_extract(message.payload_json, '$.createdAt')
        ) AS joined,
        -- Not from the subagent, its parent or its own subagents. Those name themselves, except in
        -- answers to questions and in scheduled prompts, which count when a person's.
        COALESCE(json_extract(message.payload_json, '$.senderThreadId'), '')
            NOT IN (thread.thread_id, thread.parent_id)
          AND NOT (
            json_extract(sender.payload_json, '$.lineage.parentThreadId') IS thread.thread_id
            AND json_extract(sender.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
          )
          AND ${isNewRequest(sql)} AS by_others
      FROM thread
      JOIN orchestration_v2_projection_messages message ON message.thread_id = thread.thread_id
      JOIN orchestration_v2_projection_runs run ON run.run_id = message.run_id
      LEFT JOIN orchestration_v2_projection_threads sender
        ON sender.thread_id = json_extract(message.payload_json, '$.senderThreadId')
      WHERE message.role = 'user' AND ${isRequest(sql)}
    )
    SELECT parent_id AS "parentId",
      -- Its subagents stay here when it is archived or moves to another environment.
      COALESCE(archived, CASE handoff WHEN 'departed' THEN (
        SELECT MAX(accepted_at) FROM orchestration_command_receipts
        WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId} AND status = 'accepted'
          AND command_type = 'thread.handoff.update'
      ) END) AS gone,
      (
        -- Only a command says that somebody stopped it: a provider that reconnects and a restart
        -- while a worktree is set up also end turns as interrupted.
        SELECT MAX(accepted_at) FROM orchestration_command_receipts
        WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId} AND status = 'accepted'
          AND command_type IN ('thread.stop', 'run.interrupt', 'thread.force-stop')
      ) AS stopped,
      -- Only a new turn counts here. The stopped one can still take an answer while it ends.
      (SELECT MAX(started) FROM asked) AS asked,
      (SELECT MAX(joined) FROM asked WHERE by_others) AS "askedByOthers",
      (
        SELECT CASE command_type WHEN 'thread.settle' THEN accepted_at END
        FROM orchestration_command_receipts
        WHERE thread.settled = 'settled' AND aggregate_kind = 'thread'
          AND aggregate_id = thread.thread_id AND status = 'accepted'
          AND command_type IN ('thread.settle', 'thread.auto-settle')
        ORDER BY accepted_at DESC, rowid DESC LIMIT 1
      ) AS settled
    FROM thread
  `;
  if (thread === undefined) return null;
  const { parentId, stopped, settled, gone, asked, askedByOthers } = thread;
  const holds = (at: string | null, since: string | null) =>
    at !== null && at >= (since ?? "") ? at : null;
  const own = latest(holds(stopped, asked), settled, gone);
  if (parentId === null) return own;
  const inherited = yield* heldSince(sql, parentId);
  return latest(own, holds(inherited, askedByOthers));
});

interface FinishedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly completedAt: string;
}

type Origins = OrchestrationV2FollowNotice["origins"];

/** The same turn can come along several ways. Somebody asked for it if any of them says so. */
const mergeOrigins = (origins: Origins): Origins => {
  const byRun = new Map<RunId, boolean>();
  for (const { runId, asked } of origins) byRun.set(runId, asked || byRun.get(runId) === true);
  return [...byRun].map(([runId, asked]) => ({ runId, asked }));
};

interface Cause {
  /** The turns this one passes on: itself, or those behind the notice it read. */
  readonly origins: Origins;
  /** The finished runs that the notice it read told of. */
  readonly read?: ReadonlyArray<RunId>;
}

const ownRuns = (sql: SqlClient.SqlClient, threadId: ThreadId, runIds: ReadonlyArray<RunId>) =>
  sql<{ readonly runId: RunId }>`
    SELECT run_id AS "runId" FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId}
      AND run_id IN (SELECT value FROM json_each(${encodeRunIds(runIds)}))
  `.pipe(Effect.map((rows) => new Set(rows.map((row) => row.runId))));

/** Those of `origins` that `threadId` neither ran nor read about before, or not before `runId`. */
const newOrigins = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  origins: Origins,
  runId: RunId | null = null,
) {
  const runIds = encodeRunIds(origins.map((origin) => origin.runId));
  const rows = yield* sql<{ readonly origin: RunId }>`
    SELECT run_id AS origin FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${runIds}))
    UNION
    SELECT json_extract(origin.value, '$.runId') AS origin
    FROM orchestration_v2_projection_messages earlier,
      json_each(earlier.payload_json, '$.notification.follow.origins') origin
    WHERE earlier.thread_id = ${threadId} AND earlier.role = 'user'
      AND json_extract(origin.value, '$.runId') IN (SELECT value FROM json_each(${runIds}))
      -- That notice never arrived, so the next one tells the same.
      AND NOT EXISTS (
        SELECT 1 FROM thread_follow_finishes finish
        WHERE finish.follower_thread_id = ${threadId} AND finish.notice_run_id = earlier.run_id
      )
      AND (${runId} IS NULL OR earlier.rowid < (
        SELECT MIN(rowid) FROM orchestration_v2_projection_messages
        WHERE run_id = ${runId} AND role = 'user'
      ))
  `;
  const known = new Set(rows.map((row) => row.origin));
  return origins.filter((origin) => !known.has(origin.runId));
});

/**
 * The subagent runs whose results these messages gave their thread. Null stands for a result without
 * a run here, such as that of a task in another environment.
 */
const readReportedRuns = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  messageIds: ReadonlyArray<string>,
) {
  // A result that joins a waiting message moves its updated_at along.
  const rows = yield* sql<
    (FinishedRun | { readonly threadId: null }) & { readonly fresh: number | null }
  >`
    SELECT child_run.thread_id AS "threadId", child_run.run_id AS "runId",
      child_run.completed_at AS "completedAt",
      json_extract(result.payload_json, '$.createdAt') > COALESCE((
        SELECT MAX(earlier.updated_at) FROM orchestration_v2_projection_messages earlier
        WHERE earlier.thread_id = message.thread_id AND earlier.role = 'user'
          AND json_extract(earlier.payload_json, '$.delegatedCompletion.parentRunId')
            = result.target_run_id
          AND earlier.rowid < message.rowid
      ), '') AS fresh
    FROM orchestration_v2_projection_messages message,
      json_each(message.payload_json, '$.delegatedCompletion.taskIds') id
    LEFT JOIN orchestration_v2_projection_subagents task ON task.subagent_id = id.value
    LEFT JOIN orchestration_v2_projection_context_transfers result
      ON result.type = 'subagent_result' AND result.source_thread_id = task.child_thread_id
        AND result.target_thread_id = message.thread_id
        AND result.target_run_id
          = json_extract(message.payload_json, '$.delegatedCompletion.parentRunId')
        AND json_extract(result.payload_json, '$.createdAt') <= message.updated_at
    LEFT JOIN orchestration_v2_projection_runs child_run
      ON child_run.run_id = json_extract(result.payload_json, '$.sourcePoint.runId')
    WHERE message.message_id IN ${sql.in(messageIds)}
    ORDER BY json_extract(result.payload_json, '$.createdAt'), result.rowid
  `;
  const byThread = Map.groupBy(rows, (row) => row.threadId);
  return [...byThread.values()].flatMap((runs) => {
    const fresh = runs.filter((run) => run.fresh === 1);
    // A message that is sent again repeats the last result.
    return fresh.length > 0 ? fresh : runs.slice(-1);
  });
});

/** What a finished run passes on, or null when it is no news to anyone. */
const readCause = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  run: FinishedRun,
): Effect.fn.Return<Cause | null, SqlError.SqlError> {
  const messages = yield* sql<{
    readonly messageId: string;
    readonly follow: string | null;
    readonly result: string | null;
    readonly request: number;
    readonly compaction: number;
  }>`
    SELECT message_id AS "messageId",
      json_extract(payload_json, '$.notification.follow') AS follow,
      json_extract(payload_json, '$.delegatedCompletion') AS result,
      ${isNewRequest(sql)} AS request,
      json_extract(payload_json, '$.idleCompaction') IS NOT NULL AS compaction
    FROM orchestration_v2_projection_messages message
    WHERE run_id = ${run.runId} AND role = 'user'
  `;
  if (messages.length > 0 && messages.every((message) => message.compaction === 1)) return null;
  const itself = (asked: boolean): Cause => ({ origins: [{ runId: run.runId, asked }] });
  if (messages.some((message) => message.request === 1)) return itself(true);
  const [only, ...others] = messages;
  if (only !== undefined && only.follow !== null && others.length === 0) {
    const { origins, runIds } = decodeFollowNotice(only.follow);
    return origins.length > 0 ? { origins, read: runIds } : null;
  }
  if (messages.length > 0 && messages.every((message) => message.result !== null)) {
    // The turn passes on what the child's turns did, since a notice can have led to those.
    const childRuns = yield* readReportedRuns(
      sql,
      messages.map((message) => message.messageId),
    );
    const childOrigins: Array<Origins[number]> = [];
    for (const childRun of childRuns) {
      if (childRun.threadId === null) return itself(false);
      const cause = yield* readCause(sql, childRun);
      // For the thread's followers this is its own work, so it doesn't count as newly asked for.
      for (const { runId } of cause?.origins ?? []) childOrigins.push({ runId, asked: false });
    }
    const origins = yield* newOrigins(sql, run.threadId, mergeOrigins(childOrigins), run.runId);
    return origins.length > 0 ? { origins } : null;
  }
  return itself(false);
});

/** How many notices in a row this one makes, and when it may come. */
const readPace = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  follower: ThreadId,
  fresh: Origins,
) {
  if (fresh.some((origin) => origin.asked)) return { rounds: 0, dueAt: 0 };
  const [latest] = yield* sql<{ readonly follow: string | null; readonly at: string }>`
    SELECT json_extract(payload_json, '$.notification.follow') AS follow, created_at AS at
    FROM orchestration_v2_projection_messages message
    WHERE thread_id = ${follower} AND role = 'user'
      AND (${isNewRequest(sql)} OR json_extract(payload_json, '$.notification.follow') IS NOT NULL)
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `;
  if (latest?.follow == null) return { rounds: 1, dueAt: 0 };
  const rounds = decodeFollowNotice(latest.follow).rounds + 1;
  if (rounds <= PROMPT_ROUNDS) return { rounds, dueAt: 0 };
  const gap = LATER_GAPS_MINUTES[rounds - PROMPT_ROUNDS - 1] ?? LATER_GAPS_MINUTES.at(-1)!;
  return { rounds, dueAt: Date.parse(latest.at) + gap * 60_000 };
});

export interface DueNotice {
  readonly finishes: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly title: string;
    /** How its latest finished turn ended. */
    readonly status: OrchestrationV2RunStatus;
  }>;
  readonly follow: OrchestrationV2FollowNotice;
}

/**
 * Forgets the finishes that a notice told an idle `follower`. A turn can end before the provider
 * accepts its message, such as in a restart or at a usage limit. Then the finishes stay, also
 * while the provider hasn't ended a stopped turn, because it can still say so.
 */
export const forgetTold = (sql: SqlClient.SqlClient, follower: ThreadId) => {
  // From this attempt on, the run has another message: someone restarted its turn with one.
  const replacedAt = sql`(
    SELECT MIN(attempt_ordinal) FROM orchestration_v2_projection_run_attempts
    WHERE run_id = sent.run_id AND json_extract(payload_json, '$.reason') = 'steering_restart'
  )`;
  return sql`
    WITH RECURSIVE sent(notice_run_id, run_id) AS (
      SELECT notice_run_id, notice_run_id FROM thread_follow_finishes
      WHERE follower_thread_id = ${follower} AND notice_run_id IS NOT NULL
      UNION
      -- Resuming a turn by hand sends its message again if that never arrived.
      SELECT sent.notice_run_id, run.run_id FROM sent
      JOIN orchestration_v2_projection_runs run ON run.thread_id = ${follower}
        AND json_extract(run.payload_json, '$.manualContinuationOfRunId') = sent.run_id
      WHERE ${replacedAt} IS NULL
    )
    DELETE FROM thread_follow_finishes
    WHERE follower_thread_id = ${follower} AND notice_run_id IN (
      SELECT sent.notice_run_id FROM sent
      JOIN orchestration_v2_projection_run_attempts attempt ON attempt.run_id = sent.run_id
      JOIN orchestration_v2_projection_provider_turns turn
        ON turn.run_attempt_id = attempt.attempt_id
      WHERE turn.status NOT IN ('pending', 'running')
        AND json_extract(turn.payload_json, '$.promptDropped') IS NOT 1
        AND (attempt.attempt_ordinal < ${replacedAt}) IS NOT 0
    )
  `;
};

/** What to tell `follower`, and when. Forgets the finishes that are no news to it. */
export const readDueNotice = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  follower: ThreadId,
) {
  const rows = yield* sql<
    FinishedRun & {
      readonly sequence: number;
      readonly title: string;
      readonly status: OrchestrationV2RunStatus;
      readonly continued: number;
    }
  >`
    SELECT finish.target_thread_id AS "threadId", finish.run_id AS "runId", finish.sequence,
      thread.title, run.status, run.completed_at AS "completedAt",
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs next
        WHERE next.thread_id = run.thread_id AND next.status IN ${sql.in(UNFINISHED)}
          AND json_extract(next.payload_json, '$.restartContinuationOfRunId') = run.run_id
      ) AS continued
    FROM thread_follow_finishes finish
    JOIN orchestration_v2_projection_runs run ON run.run_id = finish.run_id
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = finish.target_thread_id
    WHERE finish.follower_thread_id = ${follower}
    ORDER BY finish.sequence
  `;
  const byThread = Map.groupBy(rows, (row) => row.threadId);
  const finishes: Array<DueNotice["finishes"][number]> = [];
  const runIds: Array<RunId> = [];
  const origins: Array<Origins[number]> = [];
  let continuing = false;
  for (const [threadId, runs] of byThread) {
    const last = runs.at(-1)!;
    if (last.continued === 1 || (yield* awaitsContinuation(sql, threadId))) {
      continuing = true;
      continue;
    }
    let status: OrchestrationV2RunStatus | undefined;
    for (const run of runs) {
      if (run.status === "rolled_back") continue;
      const cause = yield* readCause(sql, run);
      if (cause === null) continue;
      const behind = cause.origins.map((origin) => origin.runId);
      const own = yield* ownRuns(sql, follower, [...behind, ...(cause.read ?? [])]);
      // It only heard of the follower's own turns, or of what those led to. A full list may be cut.
      const complete = behind.length < MAX_ORIGINS;
      if (complete && behind.every((id) => own.has(id))) continue;
      if (cause.read?.every((id) => own.has(id))) continue;
      status = run.status;
      origins.push(...cause.origins);
    }
    if (status === undefined) {
      yield* sql`
        DELETE FROM thread_follow_finishes WHERE follower_thread_id = ${follower}
          AND target_thread_id = ${threadId} AND sequence <= ${last.sequence}
      `;
    } else {
      finishes.push({ threadId, title: last.title, status });
      runIds.push(last.runId);
    }
  }
  if (finishes.length === 0) return { notice: null, dueAt: 0, continuing };
  const fresh = yield* newOrigins(sql, follower, mergeOrigins(origins));
  const { rounds, dueAt } = yield* readPace(sql, follower, fresh);
  const passedOn = fresh
    .toSorted((left, right) => Number(right.asked) - Number(left.asked))
    .slice(0, MAX_ORIGINS);
  const notice: DueNotice = { finishes, follow: { runIds, origins: passedOn, rounds } };
  return { notice, dueAt, continuing };
});

/** Anything that happens in a thread raises this. */
export const readLatestSequence = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly sequence: number }>`
    SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
  `.pipe(Effect.map((rows) => rows[0]?.sequence ?? 0));

/** `sequence` is the follower's latest one from before the notice was chosen. */
export const noticeCommandId = (sequence: number, id: string) =>
  CommandId.make(`server:follow-notice:${sequence}:${id}`);
const NOTICE_COMMAND = /^server:follow-notice:(\d+):/;
export const isNoticeCommand = (commandId: CommandId) => NOTICE_COMMAND.test(commandId);

/**
 * Whether the notice that `command` sends still holds. If it doesn't arrive, its finishes get one
 * more notice. Call before storing the events, in the same transaction.
 */
export const acceptNotice = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  follower: ThreadId,
  command: {
    readonly commandId: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  },
) {
  const chosenAt = Number(NOTICE_COMMAND.exec(command.commandId)?.[1]);
  const [notice] = command.events.flatMap((event) =>
    event.type === "message.updated" && event.payload.notification?.follow !== undefined
      ? [event.payload.notification.follow]
      : [],
  );
  // Without a worktree to run in, even an idle thread queues its messages.
  const [runId] = command.events.flatMap((event) =>
    event.type === "run.created" && event.payload.status !== "queued" ? [event.payload.id] : [],
  );
  if (notice === undefined || runId === undefined) return false;
  // Anything that happened in the thread since then can make it wrong.
  if (
    (yield* readLatestSequence(sql, follower)) !== chosenAt ||
    (yield* heldSince(sql, follower)) !== null
  )
    return false;
  const untold = yield* sql<{ readonly target: ThreadId; readonly sequence: number }>`
    SELECT target_thread_id AS target, sequence FROM thread_follow_finishes
    WHERE follower_thread_id = ${follower} AND run_id IN ${sql.in(notice.runIds)}
  `;
  if (untold.length !== notice.runIds.length) return false;
  for (const { target, sequence } of untold) {
    yield* sql`
      DELETE FROM thread_follow_finishes WHERE follower_thread_id = ${follower}
        AND target_thread_id = ${target} AND sequence <= ${sequence} AND notice_run_id IS NOT NULL
    `;
    yield* sql`
      UPDATE thread_follow_finishes SET notice_run_id = ${runId}
      WHERE follower_thread_id = ${follower} AND target_thread_id = ${target}
        AND sequence <= ${sequence}
    `;
  }
  return true;
});
