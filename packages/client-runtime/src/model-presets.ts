import {
  MAX_MODEL_PRESET_ID_LENGTH,
  MODEL_PRESET_NEW_THREAD_COMMAND_PATTERN,
  type KeybindingCommand,
} from "@t3tools/contracts/keybindings";
import type { ModelPreset, ModelPresetId } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

const COMMAND_PREFIX = "chat.newPreset.";
const isModelPresetCommand = Schema.is(MODEL_PRESET_NEW_THREAD_COMMAND_PATTERN);

export function commandForModelPreset(presetId: string): KeybindingCommand | null {
  const command = `${COMMAND_PREFIX}${presetId}`;
  return isModelPresetCommand(command) ? command : null;
}

export function presetIdForModelPresetCommand(command: string): string | null {
  return isModelPresetCommand(command) ? command.slice(COMMAND_PREFIX.length) : null;
}

function truncateSlug(slug: string, maxLength: number): string {
  return slug.slice(0, maxLength).replace(/-+$/, "");
}

export function nextModelPresetId(name: string, existingIds: ReadonlyArray<string>): ModelPresetId {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = truncateSlug(slug, MAX_MODEL_PRESET_ID_LENGTH) || "preset";
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;

  for (let index = 2; ; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${truncateSlug(base, MAX_MODEL_PRESET_ID_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function findModelPresetByCommand(
  presets: ReadonlyArray<ModelPreset>,
  command: string,
): ModelPreset | null {
  const presetId = presetIdForModelPresetCommand(command);
  if (presetId === null) return null;
  return presets.find((preset) => preset.id === presetId) ?? null;
}

/** Environments missing from `hostOrder` keep their original order after the listed ones. */
export function orderEnvironmentsByHostOrder<T extends { readonly environmentId: string }>(
  environments: ReadonlyArray<T>,
  hostOrder: ReadonlyArray<string>,
): ReadonlyArray<T> {
  const rankOf = (environment: T) => {
    const index = hostOrder.indexOf(environment.environmentId);
    return index === -1 ? hostOrder.length : index;
  };
  return [...environments].sort((a, b) => rankOf(a) - rankOf(b));
}
