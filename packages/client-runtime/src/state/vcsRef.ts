import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRef as ContractVcsRef,
} from "@t3tools/contracts/git";

export interface VcsRefTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query?: string | null;
}

export type VcsRef = ContractVcsRef;

export function mergeBranchRefPages(pages: ReadonlyArray<VcsListRefsResult>) {
  const refs = new Map<string, VcsRef>();
  for (const page of pages) {
    for (const ref of page.refs) {
      const previous = refs.get(ref.name);
      // Older servers can return both refs for a short name that checks out the local branch.
      if (!ref.isRemote || previous === undefined || previous.isRemote) {
        refs.set(ref.name, ref);
      }
    }
  }
  return [...refs.values()];
}

export function vcsRefPageInput(
  cwd: string,
  query: string,
  cursor: number | undefined,
  limit: number,
  refKind?: VcsListRefsInput["refKind"],
): VcsListRefsInput {
  return {
    cwd,
    ...(query.length > 0 ? { query } : {}),
    ...(cursor === undefined ? {} : { cursor }),
    ...(refKind === undefined ? {} : { refKind }),
    ...(query.length === 0 && cursor === undefined ? { refresh: true } : {}),
    limit,
  };
}
