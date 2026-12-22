import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn(async () => {}) }));

import { relaunch } from "@tauri-apps/plugin-process";
import { DEV_RESTART_HINT, isDevRuntime, restartApp } from "./appRestart";

const mockedRelaunch = vi.mocked(relaunch);

beforeEach(() => {
  mockedRelaunch.mockClear();
});

describe("isDevRuntime", () => {
  it("is true only when DEV is true and MODE is development", () => {
    expect(isDevRuntime({ DEV: true, MODE: "development" })).toBe(true);
    expect(isDevRuntime({ DEV: false, MODE: "production" })).toBe(false);
    expect(isDevRuntime({ DEV: true, MODE: "test" })).toBe(false);
  });
});

describe("restartApp", () => {
  it("rejects with the dev hint and never relaunches in dev", async () => {
    await expect(restartApp({ DEV: true, MODE: "development" })).rejects.toThrow(DEV_RESTART_HINT);
    expect(mockedRelaunch).not.toHaveBeenCalled();
  });

  it("relaunches once in production", async () => {
    await expect(restartApp({ DEV: false, MODE: "production" })).resolves.toBeUndefined();
    expect(mockedRelaunch).toHaveBeenCalledTimes(1);
  });

  it("follows the production path under Vitest", async () => {
    await expect(restartApp()).resolves.toBeUndefined();
    expect(mockedRelaunch).toHaveBeenCalledTimes(1);
  });
});
