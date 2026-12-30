import {
  projectHasReadyProvider,
  resolveNewThreadProject,
  selectDefaultRootProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";

import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { readMobileProjectGroupingSettings } from "./project-grouping";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom } from "./server";
import { readEnvironmentScope } from "./session";

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  return resolveNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: readMobileProjectGroupingSettings(),
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(
        connectedIds.includes(environmentId) &&
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        configs.get(environmentId),
        id,
      ),
  });
}

/** Fork: the project on a machine's `defaultProjectRoot` setting, which new threads open on. */
export function readDefaultRootProject(): EnvironmentProject | undefined {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  return selectDefaultRootProject({
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    defaultRootFor: (environmentId) => configs.get(environmentId)?.settings.defaultProjectRoot,
  });
}

/** `readDefaultRootProject` in the shape of the saved last project, which it replaces. */
export function readDefaultRootThreadProject() {
  const project = readDefaultRootProject();
  return project && { environmentId: project.environmentId, projectId: project.id };
}
