import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ThreadFollowInput,
  ThreadFollowResult,
  ThreadUnfollowInput,
  ThreadUnfollowResult,
} from "@t3tools/contracts/threadFollow";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ThreadFollows } from "../../../threadFollow/ThreadFollows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  ThreadFollows,
];

const FollowThreadTool = Tool.make("follow_thread", {
  description:
    "Wake this thread each time another thread in this environment finishes a turn, until you call `unfollow_thread`. Only turns that finish from now on count, so check the returned `status`. Then end your turn; don't poll or wait. While nobody asks for anything new, wakes slow down to one per 15 minutes. Not for tasks you delegated: they already report back. For one turn only, use `monitor_start` with `thread-run`.",
  parameters: ThreadFollowInput,
  success: ThreadFollowResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Follow a thread")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UnfollowThreadTool = Tool.make("unfollow_thread", {
  description: "Stop being woken when a thread you follow finishes a turn.",
  parameters: ThreadUnfollowInput,
  success: ThreadUnfollowResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Unfollow a thread")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const FollowToolkit = Toolkit.make(FollowThreadTool, UnfollowThreadTool);
