import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef, triageCommandForEnvironment } from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { type M, useMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { currentClientMetadata } from "~/connection/platform";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { writeTextToClipboard } from "./useCopyToClipboard";
import { useNewThreadHandler } from "./useHandleNewThread";
import { useScratchProject } from "./useScratchProject";

const copyTriageCliCommand = (command: string, m: M) =>
  writeTextToClipboard(command, {
    target: "command",
    unavailableMessage: msg("Clipboard API is unavailable while copying command."),
    failureMessage: msg("Failed to copy command to the clipboard."),
  }).catch(() =>
    toastManager.add({
      type: "error",
      title: m(msg`Could not copy. Type ${{ command }} instead.`),
    }),
  );

/**
 * In-app `t3 triage`: the server writes the session files and starts cloning
 * the matching source, then a No project draft opens with the playbook linked.
 * The draft hero explains the rest; the user picks a provider and describes
 * the problem.
 */
export function useStartTriage() {
  const m = useMessages();
  const router = useRouter();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const handleNewThread = useNewThreadHandler();
  const prepare = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });

  // With no draft to show, a toast is the only place to point at the CLI.
  const fail = (environmentId: EnvironmentId, description: string) => {
    const command = triageCommandForEnvironment(
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
    );
    return toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not start triage")),
        description: command
          ? m(msg`${{ description }} Run ${{ command }} in a terminal on that machine instead.`)
          : `${description} ${m(msg("Run triage with the CLI installed on that machine."))}`,
        timeout: 0,
        ...(command
          ? {
              actionProps: {
                children: m(msg("Copy command")),
                onClick: () => void copyTriageCliCommand(command, m),
              },
            }
          : {}),
        // "Copy command" is the copy that helps here, not the error text.
        data: { hideCopyButton: true },
      }),
    );
  };
  const failWith = (
    environmentId: EnvironmentId,
    result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  ) => {
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    fail(environmentId, thrownErrorMessage(error, m) ?? m(msg("An error occurred.")));
  };

  // `routeChanged` tells the steps the user went elsewhere while they waited;
  // the draft then stays closed instead of pulling them away.
  const openTriageDraft = async (environmentId: EnvironmentId, routeChanged: () => boolean) => {
    const prepared = await prepare({
      environmentId,
      input: { client: currentClientMetadata() },
    });
    if (prepared._tag === "Failure") return failWith(environmentId, prepared);
    const project = await openScratch({ environmentId, input: {} });
    if (project._tag === "Failure") return failWith(environmentId, project);
    if (routeChanged()) return;
    // A null result means the user went elsewhere; only a throw is a failure.
    await handleNewThread(scopeProjectRef(project.value.environmentId, project.value.id), {
      prompt: prepared.value.prompt,
    }).catch(() => fail(environmentId, m(msg("T3 Code could not open a new thread."))));
  };

  return async (environmentId: EnvironmentId) => {
    if (scratchWorkspaceRootFor(environmentId) === null) {
      fail(environmentId, m(msg("This machine cannot start threads without a project.")));
      return;
    }
    const requestingRouteHref = router.state.location.href;
    // The palette is already closed, and a slow network can hold up the source
    // lookup, so say something when the draft does not open at once.
    let pendingToastId: ReturnType<typeof toastManager.add> | undefined;
    const pendingTimer = setTimeout(() => {
      pendingToastId = toastManager.add({
        type: "loading",
        title: m(msg("Starting triage…")),
        timeout: 0,
      });
    }, 400);
    await openTriageDraft(
      environmentId,
      () => router.state.location.href !== requestingRouteHref,
    ).finally(() => {
      clearTimeout(pendingTimer);
      if (pendingToastId !== undefined) toastManager.close(pendingToastId);
    });
  };
}
