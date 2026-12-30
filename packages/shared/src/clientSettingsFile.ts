import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type ClientSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { fromLenientJson } from "./schemaJson.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

/** Settings that describe one device or install, so a change never relays to another. */
export const DEVICE_ONLY_CLIENT_SETTING_KEYS: ReadonlySet<keyof ClientSettings> = new Set<
  keyof ClientSettings
>([
  "voiceMicrophone",
  "voiceMicrophones",
  "onboardingCompletedAt",
  "githubStarPromptDismissed",
  "labsWarningAccepted",
  "telemetryTier",
  "telemetryTierUpdatedAt",
]);

/** Copies the patch without device-only keys and without keys whose value is undefined. */
export function filterRelayableClientSettingsPatch(
  patch: ClientSettingsPatch,
): ClientSettingsPatch {
  const relayable: { -readonly [K in keyof ClientSettingsPatch]: ClientSettingsPatch[K] } = {
    ...patch,
  };
  for (const key of DEVICE_ONLY_CLIENT_SETTING_KEYS) delete relayable[key];
  for (const [key, value] of Object.entries(relayable)) {
    if (value === undefined) Reflect.deleteProperty(relayable, key);
  }
  return relayable;
}

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
/** Reads saved client settings. A value this build cannot read uses its default; the rest load. */
export const SavedClientSettings = ClientSettingsSchema.mapFields(
  (fields) =>
    Record.map(fields, (field: Schema.Top, key) =>
      field.pipe(
        Schema.catchDecoding(() =>
          Effect.succeed(Option.fromUndefinedOr(DEFAULT_CLIENT_SETTINGS[key])),
        ),
      ),
    ) as unknown as typeof fields,
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(SavedClientSettings);

/** Decodes the file's `{ settings: {...} }` document or its flat legacy shape. */
export const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  // Select the shape before validation so invalid legacy settings cannot become defaults.
  return yield* decodeClientSettingsValue(
    Object.hasOwn(document, "settings") ? document.settings : document,
  );
});
