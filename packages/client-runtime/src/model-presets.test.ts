import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelPreset } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import {
  commandForModelPreset,
  findModelPresetByCommand,
  nextModelPresetId,
  orderEnvironmentsByHostOrder,
  presetIdForModelPresetCommand,
} from "./model-presets.ts";

const INVALID_IDS = ["", "-fast", "Fast", "a b", "a.b", "a".repeat(25)];

describe("model preset commands", () => {
  it("round-trips valid preset ids", () => {
    for (const id of ["fast", "opus-2", "4o", "a".repeat(24)]) {
      const command = commandForModelPreset(id);
      expect(command).toBe(`chat.newPreset.${id}`);
      expect(presetIdForModelPresetCommand(`chat.newPreset.${id}`)).toBe(id);
    }
  });

  it("rejects invalid ids and unrelated commands", () => {
    for (const id of INVALID_IDS) {
      expect(commandForModelPreset(id)).toBeNull();
      expect(presetIdForModelPresetCommand(`chat.newPreset.${id}`)).toBeNull();
    }
    expect(presetIdForModelPresetCommand("chat.new")).toBeNull();
    expect(presetIdForModelPresetCommand("script.fast.run")).toBeNull();
  });
});

describe("nextModelPresetId", () => {
  it("slugifies the name", () => {
    expect(nextModelPresetId("  Opus 5.6 (High)! ", [])).toBe("opus-5-6-high");
  });

  it("falls back to preset when the name has no usable characters", () => {
    expect(nextModelPresetId("", [])).toBe("preset");
    expect(nextModelPresetId("速い", ["preset"])).toBe("preset-2");
  });

  it("appends the first free suffix", () => {
    expect(nextModelPresetId("Fast", ["fast", "fast-2"])).toBe("fast-3");
  });

  it("stays within 24 characters, including the suffix", () => {
    const long = "a".repeat(40);
    expect(nextModelPresetId(long, [])).toBe("a".repeat(24));
    expect(nextModelPresetId(long, ["a".repeat(24)])).toBe(`${"a".repeat(22)}-2`);
  });

  it("does not leave a trailing dash when truncating", () => {
    expect(nextModelPresetId(`${"a".repeat(23)} b`, [])).toBe("a".repeat(23));
  });
});

describe("findModelPresetByCommand", () => {
  const preset: ModelPreset = {
    id: "fast",
    name: "Fast",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
  };

  it("finds the preset the command names", () => {
    expect(findModelPresetByCommand([preset], "chat.newPreset.fast")).toBe(preset);
  });

  it("returns null for a missing preset or another command", () => {
    expect(findModelPresetByCommand([preset], "chat.newPreset.slow")).toBeNull();
    expect(findModelPresetByCommand([preset], "chat.new")).toBeNull();
  });
});

describe("orderEnvironmentsByHostOrder", () => {
  const environments = ["a", "b", "c", "d"].map((environmentId) => ({ environmentId }));
  const order = (hostOrder: ReadonlyArray<string>) =>
    orderEnvironmentsByHostOrder(environments, hostOrder).map((entry) => entry.environmentId);

  it("puts listed hosts first, skips unknown ids, and keeps the rest in place", () => {
    expect(order(["d", "missing", "b"])).toEqual(["d", "b", "a", "c"]);
  });

  it("keeps the original order when no host order is set", () => {
    expect(order([])).toEqual(["a", "b", "c", "d"]);
  });
});
