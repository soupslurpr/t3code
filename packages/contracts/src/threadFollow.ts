import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import { OrchestratorMcpThreadStatus } from "./orchestratorMcp.ts";

/** Each follow can wake its thread, so one thread cannot follow a whole project. */
export const MAX_FOLLOWED_THREADS = 50;

export const ThreadFollowInput = Schema.Struct({
  threadId: Schema.optional(ThreadId).annotate({
    description: "Thread to follow. Omit to list the threads you follow.",
  }),
});
export type ThreadFollowInput = typeof ThreadFollowInput.Type;

export const FollowedThread = Schema.Struct({
  threadId: ThreadId,
  link: Schema.String,
  status: OrchestratorMcpThreadStatus,
  followedAt: IsoDateTime,
});
export type FollowedThread = typeof FollowedThread.Type;

export const ThreadFollowResult = Schema.Struct({
  /** Every thread the caller follows now, oldest first. */
  following: Schema.Array(FollowedThread),
});
export type ThreadFollowResult = typeof ThreadFollowResult.Type;

export const ThreadUnfollowInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  all: Schema.optional(Schema.Boolean).annotate({ description: "Unfollow every thread." }),
}).check(
  Schema.makeFilter((input) =>
    (input.threadId !== undefined) !== (input.all === true)
      ? true
      : "Pass either threadId or all: true.",
  ),
);
export type ThreadUnfollowInput = typeof ThreadUnfollowInput.Type;

export const ThreadUnfollowResult = Schema.Struct({
  unfollowed: Schema.Array(ThreadId),
});
export type ThreadUnfollowResult = typeof ThreadUnfollowResult.Type;
