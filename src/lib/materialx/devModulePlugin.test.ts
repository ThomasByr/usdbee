import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { materialxDevModulePlugin } from "../../../vite.config.js";

interface FakeReq {
  method: string;
  url?: string;
}

interface FakeRes {
  statusCode: number;
  headers: Record<string, string | number>;
  body: Buffer | null;
  ended: boolean;
  endCount: number;
  setHeader(name: string, value: string | number): void;
  end(chunk?: Buffer | string): void;
}

type Middleware = (req: FakeReq, res: FakeRes, next: (err?: unknown) => void) => Promise<void> | void;

function captureHandler(): Middleware {
  let handler: Middleware | undefined;
  const server = {
    middlewares: {
      use: (fn: Middleware) => {
        handler = fn;
      },
    },
  };
  const plugin = materialxDevModulePlugin();
  type Hook = (this: unknown, server: unknown) => void;
  // Only the `middlewares.use` seam is needed; the rest of ViteServer is unused.
  const hook = plugin.configureServer as unknown as Hook | undefined;
  if (typeof hook !== "function") {
    throw new Error("configureServer is not a function");
  }
  hook.call({}, server);
  if (!handler) {
    throw new Error("middleware was not registered");
  }
  return handler;
}

function makeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 0,
    headers: {},
    body: null,
    ended: false,
    endCount: 0,
    setHeader(name, value) {
      res.headers[name.toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk !== undefined) {
        res.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
      res.ended = true;
      res.endCount += 1;
    },
  };
  return res;
}

const realWasm = readFileSync(new URL("../../../static/materialx/JsMaterialXCore.wasm", import.meta.url));

describe("materialxDevModulePlugin", () => {
  it("registers a serve-only plugin with configureServer", () => {
    const plugin = materialxDevModulePlugin();
    expect(plugin.apply).toBe("serve");
    expect(typeof plugin.name).toBe("string");
    expect(plugin.name.length).toBeGreaterThan(0);
    expect(typeof plugin.configureServer).toBe("function");
  });

  it("serves the MaterialX ESM module with a query string", async () => {
    const next = vi.fn();
    const res = makeRes();
    await captureHandler()({ method: "GET", url: "/materialx/JsMaterialXCore.js?import" }, res, next);

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(res.body?.toString("utf8")).toContain("export default");
    expect(res.endCount).toBe(1);
    expect(next).not.toHaveBeenCalled();
  });

  it("serves the MaterialX WASM binary with the real disk bytes", async () => {
    for (const url of ["/materialx/JsMaterialXCore.wasm", "/materialx/JsMaterialXCore.wasm?import"]) {
      const next = vi.fn();
      const res = makeRes();
      await captureHandler()({ method: "GET", url }, res, next);

      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/wasm");
      expect(res.headers["content-length"]).toBe(realWasm.byteLength);
      expect(res.body?.equals(realWasm)).toBe(true);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it.each([
    "/src/main.ts",
    "/materialx/",
    "/materialx/sub/file.js?import",
    "/materialx/../package.json?import",
    "/materialx/%2e%2e/package.json?import",
    "/materialx/%2Fetc%2Fpasswd.js",
    "/materialx/.hidden.js",
    "/materialx/LICENSE-materialx.txt",
    "/materialx/JsMaterialXCore.exe",
  ])("passes through non-matching URL %s", async (url) => {
    const next = vi.fn();
    const res = makeRes();
    await captureHandler()({ method: "GET", url }, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith();
    expect(res.endCount).toBe(0);
  });

  it("passes through non-GET requests", async () => {
    const next = vi.fn();
    const res = makeRes();
    await captureHandler()({ method: "POST", url: "/materialx/JsMaterialXCore.js" }, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith();
    expect(res.endCount).toBe(0);
  });

  it("passes through a missing asset file without ending the response", async () => {
    const next = vi.fn();
    const res = makeRes();
    await captureHandler()(
      { method: "GET", url: "/materialx/__missing_test_asset_12345.js?import" },
      res,
      next,
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]?.[0]).toBeUndefined();
    expect(res.endCount).toBe(0);
  });

  it("routes a header write failure to next without ending the response", async () => {
    const next = vi.fn();
    const res = makeRes();
    res.setHeader = () => {
      throw new Error("boom-header");
    };

    await expect(
      Promise.resolve(captureHandler()({ method: "GET", url: "/materialx/JsMaterialXCore.js" }, res, next)),
    ).resolves.toBeUndefined();

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((next.mock.calls[0]?.[0] as Error).message).toBe("boom-header");
    expect(res.endCount).toBe(0);
  });
});
