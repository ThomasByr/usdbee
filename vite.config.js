import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;
const materialxDir = fileURLToPath(new URL("./static/materialx", import.meta.url));

// Vite dev appends `?import` to dynamic imports and rejects publicDir JS from the module graph,
// so serve the vendored MaterialX ESM/WASM directly in dev. Production imports natively via publicDir.
/** @returns {import("vite").Plugin} */
export function materialxDevModulePlugin() {
  return {
    name: "usdbee-materialx-dev-module",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== "GET") {
          next();
          return;
        }
        const raw = req.url ?? "";
        const q = raw.indexOf("?");
        const pathname = q === -1 ? raw : raw.slice(0, q);
        const match = /^\/materialx\/([A-Za-z0-9][A-Za-z0-9._-]*\.(js|wasm))$/.exec(pathname);
        if (!match || match[1].includes("..")) {
          next();
          return;
        }
        const name = match[1];
        let data;
        try {
          data = await readFile(join(materialxDir, name));
        } catch (err) {
          if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
            next();
            return;
          }
          next(err);
          return;
        }
        try {
          res.statusCode = 200;
          res.setHeader(
            "Content-Type",
            name.endsWith(".wasm") ? "application/wasm" : "text/javascript; charset=utf-8",
          );
          res.setHeader("Content-Length", data.byteLength);
          res.end(data);
        } catch (err) {
          next(err);
        }
      });
    },
  };
}

export default defineConfig(async () => ({
  plugins: [svelte(), materialxDevModulePlugin()],
  publicDir: "static",

  // Vitest resolves bare imports with SSR conditions, which lands on
  // svelte's server runtime (mount is unavailable there). Pin the browser
  // condition so Svelte rune modules resolve the browser runtime. Static assets
  // are an HTTP path in the app, so tests need the folder behind that path.
  ...(process.env.VITEST
    ? {
        resolve: {
          conditions: ["browser"],
          alias: { "/materialx": materialxDir },
        },
      }
    : {}),

  // Tauri expects a fixed port, fail if that port is not available.
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    outDir: "build",
    chunkSizeWarningLimit: 2000,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "svelte", test: /node_modules[\\/]svelte[\\/]/ },
            { name: "three", test: /node_modules[\\/]three[\\/]/ },
          ],
        },
      },
    },
  },

  // Only src and mcp hold real tests.
  test: {
    include: ["{src,mcp}/**/*.{test,spec}.{ts,mjs}"],
  },
}));
