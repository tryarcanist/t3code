import { useAtomValue } from "@effect/atom-react";
import {
  commandForModelPreset,
  nextModelPresetId,
  presetIdForModelPresetCommand,
} from "@t3tools/client-runtime/model-presets";
import type { ServerProvider } from "@t3tools/contracts/server";
import { MAX_MODEL_PRESETS, type ModelPreset } from "@t3tools/contracts/settings";
import {
  createModelSelection,
  pickModelSelection,
  selectableProviderOptionChoices,
} from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  updateClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";
import { shortcutLabelForCommand } from "~/keybindings";
import {
  deriveProviderInstanceEntries,
  getDefaultProviderInstanceModel,
} from "~/providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS, primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Kbd } from "../ui/kbd";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const MAX_PRESET_NAME_LENGTH = 64;
/** Select value for an option the preset leaves to the provider; never saved. */
const UNSET_OPTION = "t3:unset";

type ModelSelection = ModelPreset["modelSelection"];

interface Choice {
  readonly value: string;
  readonly label: string;
}

/** Keeps a saved value selectable after the provider stops listing it. */
function withSavedChoice(choices: ReadonlyArray<Choice>, value: string): ReadonlyArray<Choice> {
  return value === "" || choices.some((choice) => choice.value === value)
    ? choices
    : [...choices, { value, label: value }];
}

function describeModelSelection({ instanceId, model, options }: ModelSelection): string {
  return [
    instanceId,
    model,
    ...(options ?? []).map((option) => `${option.id}: ${option.value}`),
  ].join(" · ");
}

export function ModelPresetsSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const presets = useClientSettings((settings) => settings.modelPresets);
  const hydrated = useClientSettingsHydrated();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { environment } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  // A null presetId is a new preset.
  const [editing, setEditing] = useState<{ readonly presetId: string | null } | null>(null);

  const atLimit = presets.length >= MAX_MODEL_PRESETS;
  const save = (modelPresets: ReadonlyArray<ModelPreset>) => {
    void updateClientSettings({ modelPresets });
    setEditing(null);
  };

  return (
    <SettingsSection
      {...searchableSetting("model-presets")}
      description={gt`Start a new thread with a saved model and options from a keyboard shortcut.`}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={!hydrated || atLimit || serverProviders.length === 0}
          onClick={() => setEditing({ presetId: null })}
        >
          <PlusIcon />
          <T>Add preset</T>
        </Button>
      }
    >
      {presets.length === 0 && editing === null ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          {serverProviders.length === 0 ? (
            <T>Connect an environment to add a model preset.</T>
          ) : (
            <T>No model presets yet.</T>
          )}
        </p>
      ) : null}
      {presets.map((preset) => {
        if (editing?.presetId === preset.id) {
          return (
            <ModelPresetForm
              key={preset.id}
              preset={preset}
              serverProviders={serverProviders}
              onCancel={() => setEditing(null)}
              onSave={(name, modelSelection) =>
                save(
                  presets.map((candidate) =>
                    candidate.id === preset.id ? { ...candidate, name, modelSelection } : candidate,
                  ),
                )
              }
            />
          );
        }
        const shortcut = shortcutLabelForCommand(keybindings, commandForModelPreset(preset.id));
        return (
          <SettingsRow
            key={preset.id}
            title={<bdi>{preset.name}</bdi>}
            description={
              <span dir="ltr" className="break-words">
                {describeModelSelection(preset.modelSelection)}
              </span>
            }
            control={
              <div className="flex flex-wrap items-center gap-2">
                {shortcut ? (
                  <Kbd>{shortcut}</Kbd>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {gt({ context: "no keyboard shortcut is assigned" })`Unbound`}
                  </span>
                )}
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt`Keybinding for ${{ name: preset.name }}`}
                  render={<Link to="/settings/keybindings" />}
                >
                  <T>Keybinding</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!hydrated}
                  aria-label={gt`Edit ${{ name: preset.name }}`}
                  onClick={() => setEditing({ presetId: preset.id })}
                >
                  {gt({ context: "verb, change a saved preset" })`Edit`}
                </Button>
                <Button
                  size="xs"
                  variant="ghost-destructive"
                  disabled={!hydrated}
                  aria-label={gt`Delete ${{ name: preset.name }}`}
                  onClick={() =>
                    void updateClientSettings({
                      modelPresets: presets.filter((candidate) => candidate.id !== preset.id),
                    })
                  }
                >
                  {gt({ context: "verb, remove a saved preset" })`Delete`}
                </Button>
              </div>
            }
          />
        );
      })}
      {editing !== null && editing.presetId === null ? (
        <ModelPresetForm
          key="new preset"
          preset={null}
          serverProviders={serverProviders}
          saveDisabled={atLimit}
          onCancel={() => setEditing(null)}
          onSave={(name, modelSelection) =>
            save([
              ...presets,
              {
                id: nextModelPresetId(name, [
                  ...presets.map((preset) => preset.id),
                  ...keybindings.flatMap((binding) => {
                    const id = presetIdForModelPresetCommand(String(binding.command));
                    return id ? [id] : [];
                  }),
                ]),
                name,
                modelSelection,
              },
            ])
          }
        />
      ) : null}
      {atLimit ? (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>
            Up to <Var>{MAX_MODEL_PRESETS}</Var> presets
          </T>
        </p>
      ) : null}
    </SettingsSection>
  );
}

function ModelPresetForm({
  preset,
  serverProviders,
  saveDisabled = false,
  onSave,
  onCancel,
}: {
  preset: ModelPreset | null;
  serverProviders: ReadonlyArray<ServerProvider>;
  saveDisabled?: boolean;
  onSave: (name: string, modelSelection: ModelSelection) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const entries = deriveProviderInstanceEntries(serverProviders);
  const readyEntries = entries.filter((entry) => entry.enabled && entry.installed);
  const offeredEntries = readyEntries.length > 0 ? readyEntries : entries;

  const [name, setName] = useState(preset?.name ?? "");
  // Null until something is picked, so a new preset follows the providers as they load.
  const [picked, setPicked] = useState<ModelSelection | null>(preset?.modelSelection ?? null);
  const firstEntry = offeredEntries[0];
  const selection =
    picked ??
    (firstEntry
      ? createModelSelection(
          firstEntry.instanceId,
          getDefaultProviderInstanceModel(serverProviders, firstEntry.instanceId) ?? "",
        )
      : null);

  const trimmedName = name.trim();
  const canSave =
    !saveDisabled && trimmedName !== "" && selection !== null && selection.model !== "";

  const models = entries.find((entry) => entry.instanceId === selection?.instanceId)?.models ?? [];
  const optionDescriptors =
    models.find((model) => model.slug === selection?.model)?.capabilities?.optionDescriptors ?? [];

  return (
    <form
      className="space-y-3 px-3 py-3 sm:px-4"
      aria-label={preset ? gt`Edit model preset` : gt`New model preset`}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) onSave(trimmedName, selection);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <PresetField label={gt`Name`}>
          <Input
            size="sm"
            aria-label={gt`Preset name`}
            value={name}
            maxLength={MAX_PRESET_NAME_LENGTH}
            onChange={(event) => setName(event.target.value)}
          />
        </PresetField>
        {selection ? (
          <>
            <PresetSelect
              label={gt`Provider`}
              value={selection.instanceId}
              choices={withSavedChoice(
                offeredEntries.map((entry) => ({
                  value: entry.instanceId,
                  label: entry.displayName,
                })),
                selection.instanceId,
              )}
              onChange={(value) => {
                const entry = entries.find((candidate) => candidate.instanceId === value);
                if (!entry || entry.instanceId === selection.instanceId) return;
                setPicked(
                  createModelSelection(
                    entry.instanceId,
                    getDefaultProviderInstanceModel(serverProviders, entry.instanceId) ?? "",
                  ),
                );
              }}
            />
            <PresetSelect
              label={gt({ context: "AI model" })`Model`}
              value={selection.model}
              choices={withSavedChoice(
                models.map((model) => ({ value: model.slug, label: model.name })),
                selection.model,
              )}
              onChange={(value) =>
                setPicked(pickModelSelection(selection, selection.instanceId, value))
              }
            />
            {optionDescriptors.map((descriptor) => {
              const saved = selection.options?.find((option) => option.id === descriptor.id)?.value;
              if (descriptor.type === "boolean") {
                const value = saved === true ? "true" : saved === false ? "false" : UNSET_OPTION;
                return (
                  <PresetSelect
                    key={descriptor.id}
                    label={descriptor.label}
                    value={value}
                    choices={[
                      {
                        value: UNSET_OPTION,
                        label: gt({
                          context: "leave a model option at its default value",
                        })`Default`,
                      },
                      { value: "true", label: gt({ context: "boolean option enabled" })`On` },
                      { value: "false", label: gt({ context: "boolean option disabled" })`Off` },
                    ]}
                    onChange={(next) => {
                      const others = (selection.options ?? []).filter(
                        (option) => option.id !== descriptor.id,
                      );
                      setPicked(
                        createModelSelection(
                          selection.instanceId,
                          selection.model,
                          next === UNSET_OPTION
                            ? others
                            : [...others, { id: descriptor.id, value: next === "true" }],
                        ),
                      );
                    }}
                  />
                );
              }
              if (descriptor.type !== "select") return null;
              const value = typeof saved === "string" ? saved : UNSET_OPTION;
              return (
                <PresetSelect
                  key={descriptor.id}
                  label={descriptor.label}
                  value={value}
                  choices={withSavedChoice(
                    [
                      {
                        value: UNSET_OPTION,
                        label: gt({
                          context: "leave a model option at its default value",
                        })`Default`,
                      },
                      ...selectableProviderOptionChoices(descriptor).map((option) => ({
                        value: option.id,
                        label: option.label,
                      })),
                    ],
                    value,
                  )}
                  onChange={(next) => {
                    const others = (selection.options ?? []).filter(
                      (option) => option.id !== descriptor.id,
                    );
                    setPicked(
                      createModelSelection(
                        selection.instanceId,
                        selection.model,
                        next === UNSET_OPTION
                          ? others
                          : [...others, { id: descriptor.id, value: next }],
                      ),
                    );
                  }}
                />
              );
            })}
          </>
        ) : null}
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" type="submit" disabled={!canSave}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  );
}

function PresetField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="text-xs text-muted-foreground">{label}</div>
      {children}
    </div>
  );
}

function PresetSelect({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: string;
  choices: ReadonlyArray<Choice>;
  onChange: (value: string) => void;
}) {
  return (
    <PresetField label={label}>
      <Select
        items={choices}
        value={value}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {choices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </PresetField>
  );
}
