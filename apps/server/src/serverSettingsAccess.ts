import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ClientServerSettingsPatch,
  ProjectProviderInstanceOverride,
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
  SourceControlWritingStyleSettings,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { redactServerSettingsForClient, type ServerSettingsService } from "./serverSettings.ts";

type SettingsService = ServerSettingsService["Service"];
type EncodedSettings = Readonly<Record<string, unknown>>;

const SERVER_SETTINGS_REDACT_CLIENT = {
  secretReferences: true,
  httpUsageLimitSources: true,
} as const;

export class ServerSettingsKeyUnknownError extends Schema.TaggedError<ServerSettingsKeyUnknownError>()(
  "ServerSettingsKeyUnknownError",
  { key: Schema.String },
) {
  override get message(): string {
    return `"${this.key}" is not a server setting. Run \`t3 settings server get\` to list them.`;
  }
}

export class ServerSettingsPatchKeyUnknownError extends Schema.TaggedError<ServerSettingsPatchKeyUnknownError>()(
  "ServerSettingsPatchKeyUnknownError",
  { key: Schema.String },
) {
  override get message(): string {
    return `"${this.key}" is not a changeable server setting.`;
  }
}

export class ProjectSettingsOverrideKeyUnknownError extends Schema.TaggedError<ProjectSettingsOverrideKeyUnknownError>()(
  "ProjectSettingsOverrideKeyUnknownError",
  { key: Schema.String },
) {
  override get message(): string {
    return `"${this.key}" is not a per-project server setting override.`;
  }
}

export class ServerSettingsInvalidError extends Schema.TaggedError<ServerSettingsInvalidError>()(
  "ServerSettingsInvalidError",
  { detail: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Invalid server settings: ${this.detail}`;
  }
}

const invalid = (cause: Schema.SchemaError) =>
  new ServerSettingsInvalidError({ detail: cause.message, cause });

const encodeSettings = Schema.encodeEffect(ServerSettings);
const encodeOverrides = Schema.encodeEffect(ProjectSettingsOverrides);

/** Saved files may hold the older text form of this setting; writes may not, as in the patch schema. */
const ProjectSettingsOverridesWrite = ProjectSettingsOverrides.mapFields((fields) => ({
  ...fields,
  sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSettings),
}));

// A misspelled nested key, such as a variable's `sensitive`, must fail rather than be dropped.
const strict = { onExcessProperty: "error" } as const;
const decodePatch = Schema.decodeUnknownEffect(ServerSettingsPatch, strict);
const decodeWirePatch = Schema.decodeUnknownEffect(ClientServerSettingsPatch, strict);
const decodeOverrides = Schema.decodeUnknownEffect(ProjectSettingsOverridesWrite, strict);

const encodeRedactedSettings = Effect.fn("ServerSettingsAccess.encodeSettings")(function* (
  settings: ServerSettings,
) {
  const encoded: EncodedSettings = yield* encodeSettings(
    redactServerSettingsForClient(settings, SERVER_SETTINGS_REDACT_CLIENT),
  ).pipe(Effect.mapError(invalid));
  return encoded;
});

const encodeRedactedOverrides = Effect.fn("ServerSettingsAccess.encodeOverrides")(function* (
  settings: ServerSettings,
  projectId: ProjectId,
) {
  const redacted = redactServerSettingsForClient(settings, SERVER_SETTINGS_REDACT_CLIENT);
  const encoded: EncodedSettings = yield* encodeOverrides(
    redacted.projectSettingsOverrides[projectId] ?? {},
  ).pipe(Effect.mapError(invalid));
  return encoded;
});

const requireOverrideKeys = (keys: ReadonlyArray<string>) =>
  Effect.forEach(
    keys,
    (key) =>
      Object.hasOwn(ProjectSettingsOverrides.fields, key)
        ? Effect.void
        : Effect.fail(new ProjectSettingsOverrideKeyUnknownError({ key })),
    { discard: true },
  );

/** Forward-compatible fields decode a bad value to a missing key, which would look saved. */
const requireNoDroppedKeys = (raw: object, decoded: object) =>
  Effect.forEach(
    Object.keys(raw),
    (key) => {
      if (Object.hasOwn(decoded, key)) return Effect.void;
      const detail = `"${key}" has an invalid value.`;
      return Effect.fail(new ServerSettingsInvalidError({ detail, cause: new Error(detail) }));
    },
    { discard: true },
  );

const isJsonObject = (value: unknown): value is EncodedSettings =>
  Predicate.isObject(value) && !Array.isArray(value);

/** Decoding drops an unknown key here too, leaving an entry that changes nothing. */
const requireProviderInstanceOverrideKeys = Effect.fn(
  "ServerSettingsAccess.requireProviderInstanceOverrideKeys",
)(function* (raw: unknown) {
  if (!isJsonObject(raw)) return;
  for (const entry of Object.values(raw)) {
    if (!isJsonObject(entry)) continue;
    for (const key of Object.keys(entry)) {
      if (Object.hasOwn(ProjectProviderInstanceOverride.fields, key)) continue;
      const detail = `Unknown providerInstances override key "${key}".`;
      return yield* new ServerSettingsInvalidError({ detail, cause: new Error(detail) });
    }
  }
});

/** Settings, or one project's overrides, as JSON values with credentials redacted. */
export const readServerSettingsEncoded = Effect.fn("ServerSettingsAccess.read")(function* (
  settingsService: SettingsService,
  options: { readonly projectId?: ProjectId; readonly key?: string } = {},
) {
  const { projectId, key } = options;
  if (projectId !== undefined) {
    if (key !== undefined) yield* requireOverrideKeys([key]);
  } else if (key !== undefined && !Object.hasOwn(ServerSettings.fields, key)) {
    return yield* new ServerSettingsKeyUnknownError({ key });
  }
  const settings = yield* settingsService.getSettings;
  const all = yield* projectId === undefined
    ? encodeRedactedSettings(settings)
    : encodeRedactedOverrides(settings, projectId);
  // An unset optional setting has no JSON value of its own.
  return { all, value: key === undefined ? all : (all[key] ?? null) };
});

/**
 * Applies a patch and returns every setting. `wireOnly` accepts just what clients may send to
 * `server.updateSettings`, leaving out keys that have their own guarded path.
 */
export const patchServerSettingsEncoded = Effect.fn("ServerSettingsAccess.patch")(function* (
  settingsService: SettingsService,
  rawPatch: Readonly<Record<string, unknown>>,
  options?: { readonly wireOnly?: boolean },
) {
  const wireOnly = options?.wireOnly === true;
  const fields = wireOnly ? ClientServerSettingsPatch.fields : ServerSettingsPatch.fields;
  // Decoding drops unknown keys, so a typo would otherwise look saved.
  for (const key of Object.keys(rawPatch)) {
    if (!Object.hasOwn(fields, key)) {
      return yield* new ServerSettingsPatchKeyUnknownError({ key });
    }
  }
  const rawProjects = isJsonObject(rawPatch.projectSettingsOverrides)
    ? Object.entries(rawPatch.projectSettingsOverrides)
    : [];
  for (const [, entry] of rawProjects) {
    if (!isJsonObject(entry)) continue;
    yield* requireOverrideKeys(Object.keys(entry));
    yield* requireProviderInstanceOverrideKeys(entry.providerInstances);
  }
  const decoded: ServerSettingsPatch = yield* (
    wireOnly ? decodeWirePatch(rawPatch) : decodePatch(rawPatch)
  ).pipe(Effect.mapError(invalid));
  yield* requireNoDroppedKeys(rawPatch, decoded);
  // This list drops entries it cannot read, which would look saved.
  if (
    Array.isArray(rawPatch.disabledSkills) &&
    decoded.disabledSkills !== undefined &&
    decoded.disabledSkills.length !== rawPatch.disabledSkills.length
  ) {
    const detail = '"disabledSkills" contains an invalid entry.';
    return yield* new ServerSettingsInvalidError({ detail, cause: new Error(detail) });
  }
  const decodedProjects: Readonly<Record<string, object | null>> =
    decoded.projectSettingsOverrides ?? {};
  for (const [projectId, entry] of rawProjects) {
    if (isJsonObject(entry)) {
      yield* requireNoDroppedKeys(entry, decodedProjects[projectId.trim()] ?? {});
    }
  }
  return yield* encodeRedactedSettings(yield* settingsService.updateSettings(decoded));
});

/** Changes or removes some of one project's overrides, keeping the rest, and returns what is left. */
export const updateProjectSettingsOverridesEncoded = Effect.fn(
  "ServerSettingsAccess.updateProjectOverrides",
)(function* (
  settingsService: SettingsService,
  projectId: ProjectId,
  options: {
    readonly patch?: Readonly<Record<string, unknown>>;
    readonly unsetKeys?: ReadonlyArray<string>;
    readonly clearAll?: boolean;
  },
) {
  if (options.clearAll === true) {
    const cleared = yield* settingsService.updateSettings({
      projectSettingsOverrides: { [projectId]: null },
    });
    return yield* encodeRedactedOverrides(cleared, projectId);
  }
  const patch = options.patch ?? {};
  const unsetKeys = options.unsetKeys ?? [];
  yield* requireOverrideKeys([...Object.keys(patch), ...unsetKeys]);
  yield* requireProviderInstanceOverrideKeys(patch.providerInstances);
  const decoded = yield* decodeOverrides(patch).pipe(Effect.mapError(invalid));
  yield* requireNoDroppedKeys(patch, decoded);
  const updated = yield* settingsService.updateProjectSettingsOverrides(
    projectId,
    (current) => {
      const next: Record<string, unknown> = { ...current, ...decoded };
      if (current?.providerInstances && decoded.providerInstances) {
        const saved: Readonly<Record<string, ProjectProviderInstanceOverride>> =
          current.providerInstances;
        next.providerInstances = {
          ...saved,
          ...Object.fromEntries(
            Object.entries(decoded.providerInstances).map(([id, entry]) => [
              id,
              { ...saved[id], ...entry },
            ]),
          ),
        };
      }
      for (const key of unsetKeys) delete next[key];
      return next as ProjectSettingsOverrides;
    },
    decoded,
  );
  return yield* encodeRedactedOverrides(updated, projectId);
});
