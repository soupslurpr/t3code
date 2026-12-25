import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UserDesktopHumanRequest } from "@t3tools/contracts/computerHuman";
import type {
  DesktopCapabilityGrant,
  DesktopGrantCapability,
  DesktopGrantPolicy,
  DesktopScreenPendingApproval,
  DesktopScreenPermissionRequest,
} from "@t3tools/contracts/desktopAuthorization";
import type {
  DesktopExecutionPendingApproval,
  UserDesktopExecutionAccessInput,
} from "@t3tools/contracts/desktopExecution";
import type { UserDesktopTarget } from "@t3tools/contracts/userDesktop";

type PendingApproval = DesktopScreenPendingApproval | DesktopExecutionPendingApproval;

export interface DesktopGrantTarget {
  readonly desktopId: string;
  readonly threadId?: ThreadId | undefined;
}

export type DesktopGrantChange =
  | {
      readonly action: "save";
      readonly capability: DesktopGrantCapability;
      readonly policy: DesktopGrantPolicy;
      readonly grant?: DesktopCapabilityGrant;
    }
  | {
      readonly action: "approve" | "deny";
      readonly pending: PendingApproval;
    }
  | {
      readonly action: "remove";
      readonly grant: DesktopCapabilityGrant;
      readonly stopWork?: boolean;
    };

export function executionAccessRequest(
  desktop: UserDesktopTarget,
  input: Omit<UserDesktopExecutionAccessInput, "desktop">,
): UserDesktopHumanRequest {
  return {
    operation: "execution",
    input: { operation: "access", desktop, input: { ...input, desktop } },
  };
}

export function screenPermissionRequest(
  desktopId: string,
  input: DesktopScreenPermissionRequest,
): UserDesktopHumanRequest {
  return {
    operation: "screen-permission",
    desktopId,
    ...input,
  };
}

export function buildDesktopGrantRequest(
  target: DesktopGrantTarget,
  execution: boolean,
  change: DesktopGrantChange,
): { readonly request: UserDesktopHumanRequest; readonly threadId?: ThreadId | undefined } {
  const { desktopId } = target;
  const desktop: UserDesktopTarget = { kind: "user", desktopId };
  if ("pending" in change) {
    const { pending } = change;
    const decision = { action: change.action, requestId: pending.requestId } as const;
    return {
      threadId: pending.threadId,
      request: execution
        ? executionAccessRequest(desktop, decision)
        : screenPermissionRequest(desktopId, {
            ...decision,
            ...(change.action === "approve" ? { policy: pending.proposedPolicy } : {}),
          }),
    };
  }
  if (change.action === "remove") {
    const { grant } = change;
    const permission = { grantId: grant.grantId, revision: grant.revision };
    const localPrompt = grant.scope === "desktop";
    return {
      threadId: grant.threadId ?? target.threadId,
      request: execution
        ? executionAccessRequest(desktop, {
            action: "revoke",
            ...permission,
            ...(change.stopWork === undefined ? {} : { stopProcesses: change.stopWork }),
            localPrompt,
          })
        : screenPermissionRequest(desktopId, { action: "remove", permission, localPrompt }),
    };
  }
  const { grant, policy, capability } = change;
  const action = grant ? "edit" : "request";
  const permission = grant ? { grantId: grant.grantId, revision: grant.revision } : undefined;
  const localPrompt = policy.scope === "desktop" || grant?.scope === "desktop";
  return {
    threadId: grant?.threadId ?? target.threadId,
    request:
      capability === "execution"
        ? executionAccessRequest(desktop, {
            action,
            ...permission,
            scope: policy.scope,
            lifetime: policy.lifetime,
            remembered: policy.remembered,
            ...(policy.deadline ? { deadline: policy.deadline } : {}),
            localPrompt,
          })
        : screenPermissionRequest(desktopId, {
            action,
            capability,
            policy,
            ...(permission ? { permission } : {}),
            localPrompt,
          }),
  };
}
