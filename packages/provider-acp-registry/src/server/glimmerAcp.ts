import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type { InitializeResponse } from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeCapabilities = Schema.decodeUnknownOption(
  Schema.Struct({
    glimmer: Schema.Struct({
      steering: Schema.optionalKey(Schema.Boolean),
      backgroundJobs: Schema.optionalKey(Schema.Boolean),
      runtimeModeSwitch: Schema.optionalKey(Schema.Boolean),
    }),
  }),
);
const capabilities = (initializeResult: InitializeResponse) =>
  Option.getOrUndefined(decodeCapabilities(initializeResult.agentCapabilities?._meta))?.glimmer;

/** Any version, even behind a wrapper. Versions before steering advertise no capabilities. */
export const isGlimmerAcp = (initializeResult: InitializeResponse) =>
  initializeResult.agentInfo?.name === "glimmer-acp";
export const glimmerReportsJobs = (initializeResult: InitializeResponse) =>
  capabilities(initializeResult)?.backgroundJobs === true;

const decodeSteerResult = Schema.decodeUnknownOption(
  Schema.Struct({ steerId: Schema.NonEmptyString }),
);
const decodeInjected = Schema.decodeUnknownOption(
  Schema.Struct({ glimmer: Schema.Struct({ steeringInjected: Schema.String }) }),
);

export const glimmerSteering: NonNullable<AcpAdapterFlavor["steering"]> = {
  supported: (initializeResult) => capabilities(initializeResult)?.steering === true,
  send: (runtime, sessionId, text, images) =>
    runtime
      .request("_glimmer/steer", { sessionId, prompt: [{ type: "text", text }, ...images] })
      .pipe(Effect.map((result) => Option.getOrUndefined(decodeSteerResult(result))?.steerId)),
  injectedSteerId: ({ update }) =>
    update.sessionUpdate === "session_info_update"
      ? Option.getOrUndefined(decodeInjected(update._meta))?.glimmer.steeringInjected
      : undefined,
  reportsDelivery: true,
};

export const glimmerRuntimeModeMeta: NonNullable<AcpAdapterFlavor["runtimeModeMeta"]> = (
  initializeResult,
  runtimeMode,
) =>
  capabilities(initializeResult)?.runtimeModeSwitch === true
    ? { glimmer: { runtimeMode } }
    : undefined;

const decodeRetained = Schema.decodeUnknownOption(
  Schema.Struct({ glimmer: Schema.Struct({ promptRetained: Schema.Boolean }) }),
);

/** A prompt whose first step hits the token limit is not kept. */
export const glimmerPromptDiscarded: NonNullable<AcpAdapterFlavor["promptDiscarded"]> = (
  response,
) => Option.getOrUndefined(decodeRetained(response._meta))?.glimmer.promptRetained === false;

const decodeJob = Schema.decodeUnknownOption(
  Schema.Struct({
    glimmer: Schema.Struct({
      jobId: Schema.String,
      // Only the `run_shell` card that owns the job carries its state; polls omit it.
      state: Schema.optionalKey(Schema.Literals(["running", "finished", "stopped"])),
      reportedToModel: Schema.optionalKey(Schema.Boolean),
      command: Schema.optionalKey(Schema.String),
      exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    }),
  }),
);
const readJob = (toolCall: AcpToolCallState) =>
  Option.getOrUndefined(decodeJob(toolCall.data.meta))?.glimmer;

export const glimmerBackgroundCommands = {
  backgroundTasksEndWithProcess: glimmerReportsJobs,
  backgroundCommandUpdate: (toolCall) => {
    const job = readJob(toolCall);
    if (job === undefined || (job.state === undefined && job.reportedToModel !== true)) return;
    if (job.reportedToModel === true) return { taskId: job.jobId, acknowledged: true };
    if (job.state !== "finished") return { taskId: job.jobId };
    const label = job.command ?? job.jobId;
    const exit = job.exitCode == null ? "" : ` with exit code ${job.exitCode}`;
    return {
      taskId: job.jobId,
      unread: {
        report: {
          kind: "command",
          label,
          outcome: job.exitCode === 0 ? "completed" : "failed",
          ...(job.exitCode == null ? {} : { exitCode: job.exitCode }),
        },
        detail: `Background command ${job.jobId} finished${exit}: ${label}\nRead its output with shell_status.`,
      },
    };
  },
} satisfies Partial<AcpAdapterFlavor>;
