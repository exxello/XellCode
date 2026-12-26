import {
  canCreateProjectInEnvironment,
  projectSupportsGitClone,
} from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { useEnvironments } from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";

export type AddProjectTarget = Pick<EnvironmentOption, "environmentId" | "label" | "machine"> & {
  readonly canClone: boolean;
  readonly canLinkExisting: boolean;
};

/**
 * Connected machines that do not have the project yet and can either link an existing
 * checkout or clone it with Git. `projectEnvironments` is the project's current machine
 * list, from `useLogicalProjectEnvironments`.
 */
export function useAddProjectTargets(
  project: EnvironmentProject | null,
  projectEnvironments: readonly Pick<EnvironmentOption, "environmentId">[] | undefined,
): readonly AddProjectTarget[] {
  const { environments } = useEnvironments();
  const canCloneEnvironments = useEnvironmentsWithScope(environments, AuthSourceControlWriteScope);
  const canOperateEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  if (!project || project.isScratch) return [];
  const supportsGitClone = projectSupportsGitClone(project);
  const hasProject = new Set([
    project.environmentId,
    ...(projectEnvironments ?? []).map((env) => env.environmentId),
  ]);
  return environments
    .filter((environment) => {
      if (
        hasProject.has(environment.environmentId) ||
        !canCreateProjectInEnvironment(environment.connection.phase) ||
        environment.serverConfig === null
      ) {
        return false;
      }
      const canClone = supportsGitClone && canCloneEnvironments.has(environment.environmentId);
      const canLinkExisting = canOperateEnvironments.has(environment.environmentId);
      return canClone || canLinkExisting;
    })
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      pinned: environment.pinned,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
      canClone: supportsGitClone && canCloneEnvironments.has(environment.environmentId),
      canLinkExisting: canOperateEnvironments.has(environment.environmentId),
    }))
    .toSorted((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
    });
}
