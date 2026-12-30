import type { ServerConfigClientSettingsPatchedPayload } from "@t3tools/contracts/server";
import {
  ClientSettingsSchema,
  type ClientSettings,
  type ClientSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  CLIENT_SETTINGS_FILE_NAME,
  filterRelayableClientSettingsPatch,
} from "@t3tools/shared/clientSettingsFile";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { readClientSettingsFile } from "./cli/settings.ts";
import * as ServerConfig from "./config.ts";
import { watchDirectoryPath } from "./watchDirectoryReplacements.ts";

export class ClientSettingsService extends Context.Service<
  ClientSettingsService,
  {
    /** Subscribes up front so edits made while a connection snapshot builds are not lost. */
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<ServerConfigClientSettingsPatchedPayload>,
      never,
      Scope.Scope
    >;
  }
>()("t3/clientSettings/ClientSettingsService") {}

const CLIENT_SETTINGS_KEYS = Struct.keys(ClientSettingsSchema.fields);

const sameValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (typeof left !== "object") return false;
  if (Equal.isEqual(left) && Equal.isEqual(right)) return Equal.equals(left, right);
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameValue(item, right[index]))
    );
  }
  const leftRecord = left as Readonly<Record<string, unknown>>;
  const rightRecord = right as Readonly<Record<string, unknown>>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) => Object.hasOwn(rightRecord, key) && sameValue(leftRecord[key], rightRecord[key]),
    )
  );
};

/** The relayable keys whose value differs, compared by structure, with their next value. */
const diffClientSettings = (
  previous: ClientSettings,
  next: ClientSettings,
): ClientSettingsPatch => {
  const diff = filterRelayableClientSettingsPatch(
    Struct.pick(
      next,
      CLIENT_SETTINGS_KEYS.filter((key) => !sameValue(previous[key], next[key])),
    ),
  );
  if (diff.loadBalancingWeights !== undefined) {
    const changedWeights: Record<string, number> = {};
    for (const [host, weight] of Object.entries(diff.loadBalancingWeights)) {
      if (previous.loadBalancingWeights[host] !== weight) {
        changedWeights[host] = weight;
      }
    }
    if (Object.keys(changedWeights).length > 0) {
      return { ...diff, loadBalancingWeights: changedWeights };
    }
    const { loadBalancingWeights: _removedOnly, ...rest } = diff;
    return rest;
  }
  return diff;
};

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  // Each patch holds only its own keys, so a slow subscriber must not lose one.
  const changes = yield* PubSub.unbounded<ServerConfigClientSettingsPatchedPayload>();
  const reloadSemaphore = yield* Semaphore.make(1);

  // An unreadable file is not an edit: the last settings read stay the base for the next diff.
  const readSettings = readClientSettingsFile(stateDir).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("Could not read client settings; keeping the last ones.", error).pipe(
        Effect.as(Option.none<ClientSettings>()),
      ),
    ),
  );
  // None until a first read succeeds, so repairing a broken file does not send every setting.
  const lastSettings = yield* Ref.make(yield* readSettings);

  const reload = Effect.gen(function* () {
    const next = yield* readSettings;
    if (Option.isNone(next)) return;
    const previous = yield* Ref.getAndSet(lastSettings, next);
    if (Option.isNone(previous)) return;
    const patch = diffClientSettings(previous.value, next.value);
    if (Object.keys(patch).length === 0) return;
    const id = yield* random.ulid;
    yield* PubSub.publish(changes, { id, patch });
  }).pipe(reloadSemaphore.withPermits(1), Effect.withSpan("ClientSettingsService.reload"));

  // Saves replace the file by rename, which ends a watch on the file itself, so watch its directory.
  const watchStateDir = Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
      const events = fs.watch(stateDir, { onReady: markReady }).pipe(
        // The database lives here too and writes constantly.
        Stream.filter((event) => path.basename(event.path) === CLIENT_SETTINGS_FILE_NAME),
        Stream.as(undefined),
        Stream.ignoreCause({ log: true }),
        Stream.ensuring(Effect.sync(markReady)),
      );
      // Reload once per new watch, for edits made while nothing was watching.
      return Stream.merge(events, Stream.fromEffect(Deferred.await(ready)));
    }),
  );

  yield* watchDirectoryPath(stateDir, watchStateDir, Effect.succeed(false)).pipe(
    // A save emits several events, and fs.watch can fire before content is flushed.
    Stream.debounce(Duration.millis(50)),
    Stream.runForEach(() => reload.pipe(Effect.ignoreCause({ log: true }))),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return ClientSettingsService.of({
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

export const layer = Layer.effect(ClientSettingsService, make);
