import type * as vscode from "vscode";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExtensionConfiguration } from "../src/config";

const values = vi.hoisted(() => new Map<string, unknown>());
vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: (section: string) => ({
      inspect: (key: string) => values.has(`${section}.${key}`)
        ? { globalValue: values.get(`${section}.${key}`) } : undefined,
      get: (key: string, fallback: unknown) => values.has(`${section}.${key}`)
        ? values.get(`${section}.${key}`) : fallback,
    }),
  },
}));

beforeEach(() => values.clear());

describe.each(["pollIntervalSeconds", "chatPollIntervalSeconds"] as const)("safe %s timer configuration", key => {
  const configuration = new ExtensionConfiguration({} as vscode.ExtensionContext);

  it.each([undefined, null, "0", "invalid", false, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "keeps malformed settings from becoming a 1ms Node timer (%s)", raw => {
      values.set(`cursorSettingSync.${key}`, raw);
      expect(configuration[key]).toBe(30);
      expect(values.get(`cursorSettingSync.${key}`)).toBe(raw);
    },
  );

  it.each([[0, 10], [-1, 10], [0.01, 10], [9.99, 10], [3601, 3600], [Number.MAX_VALUE, 3600]])(
    "bounds out-of-schema seconds without timer overflow (%s)", (raw, seconds) => {
      values.set(`cursorSettingSync.${key}`, raw);
      expect(configuration[key]).toBe(seconds);
      expect(configuration[key] * 1000).toBeGreaterThanOrEqual(10_000);
      expect(configuration[key] * 1000).toBeLessThanOrEqual(3_600_000);
    },
  );

  it.each([10, 10.5, 30, 120, 3600])("preserves supported intervals (%s)", seconds => {
    values.set(`cursorSettingSync.${key}`, seconds);
    expect(configuration[key]).toBe(seconds);
  });

  it("normalizes legacy values while preserving the current namespace's precedence", () => {
    values.set(`cursorSync.${key}`, 2 ** 32);
    expect(configuration[key]).toBe(3600);
    values.set(`cursorSettingSync.${key}`, 60);
    expect(configuration[key]).toBe(60);
  });
});
