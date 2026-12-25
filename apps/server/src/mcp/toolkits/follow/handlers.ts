import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { MAX_FOLLOWED_THREADS, type FollowedThread } from "@t3tools/contracts/threadFollow";
import * as Effect from "effect/Effect";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ThreadFollows } from "../../../threadFollow/ThreadFollows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { threadStatus } from "../../OrchestratorMcpService.ts";
import { threadNotFound, unavailable } from "../../threadAccess.ts";
import { FollowToolkit } from "./tools.ts";

const threadScope = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "Following threads")),
);

const readShell = Effect.fnUntraced(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService;
  return yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
});

const listFollowing = Effect.fnUntraced(function* (follower: ThreadId) {
  const scope = yield* threadScope;
  const follows = yield* ThreadFollows;
  const following: Array<FollowedThread> = [];
  for (const { threadId, followedAt } of yield* follows
    .list(follower)
    .pipe(Effect.mapError(unavailable))) {
    const shell = yield* readShell(threadId);
    if (shell === null) continue;
    following.push({
      threadId,
      link: McpInvocationContext.threadLinkFor(scope, threadId, shell.title),
      status: threadStatus(shell),
      followedAt,
    });
  }
  return { following };
});

const handlers = {
  follow_thread: McpToolAccess.actsAsCaller(({ threadId: target }) =>
    Effect.gen(function* () {
      const scope = yield* threadScope;
      const follower = scope.thread.threadId;
      if (target === undefined) return yield* listFollowing(follower);
      if (target === follower) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A thread cannot follow itself.",
        });
      }
      const shell = yield* readShell(target);
      if (shell === null || shell.deletedAt !== null) {
        return yield* threadNotFound(
          yield* ThreadManagementService,
          scope,
          target,
          `Thread ${target} was not found in this environment.`,
        );
      }
      if (isProviderNativeSubagentThread(shell)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread ${target} is a subagent its provider runs inside another thread, so it has no turns of its own to follow.`,
        });
      }
      const follows = yield* ThreadFollows;
      const outcome = yield* follows
        .follow({ follower, target })
        .pipe(Effect.mapError(unavailable));
      switch (outcome) {
        case "following":
          return yield* listFollowing(follower);
        case "limit_reached":
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `You already follow ${MAX_FOLLOWED_THREADS} threads. Unfollow one first.`,
          });
        case "target_unavailable":
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Thread ${target} is archived or moved to another environment, so it finishes no more turns here.`,
          });
      }
    }),
  ),
  unfollow_thread: McpToolAccess.actsAsCaller(({ threadId: target }) =>
    Effect.gen(function* () {
      const follower = (yield* threadScope).thread.threadId;
      const follows = yield* ThreadFollows;
      return {
        unfollowed: yield* follows
          .unfollow({ follower, ...(target === undefined ? {} : { target }) })
          .pipe(Effect.mapError(unavailable)),
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof FollowToolkit.tools>;

export const layer = McpToolAccess.toLayer(FollowToolkit, handlers);
