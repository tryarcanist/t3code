import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { selectDefaultRootProject } from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects } from "../state/entities";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentServerConfigsAtom } from "../state/server";

/** Fork: the project on a machine's `defaultProjectRoot` setting, this machine's first. */
export function readDefaultRootProject(
  projects: ReadonlyArray<EnvironmentProject> = readProjects(),
): EnvironmentProject | null {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  return (
    selectDefaultRootProject({
      projects,
      defaultRootFor: (environmentId) => configs.get(environmentId)?.settings?.defaultProjectRoot,
      preferredEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
    }) ?? null
  );
}

export function readDefaultRootProjectRef(): ScopedProjectRef | null {
  const project = readDefaultRootProject();
  return project === null ? null : scopeProjectRef(project.environmentId, project.id);
}
