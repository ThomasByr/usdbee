# <img src="app-icon.png" alt="USDBEE Logo" width="32" height="32" /> USDBEE

<p align="center">
  <img src="assets/images/demo.webp" alt="USDBEE Demo" width="480" />
</p>

> Lightweight USD viewer built with Tauri, and Three.js.

[![Rust](https://img.shields.io/badge/Rust-1.101+-orange?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![OpenUSD](https://img.shields.io/badge/OpenUSD.rs-0.9.0-green?logo=openlayers&logoColor=white)](https://docs.rs/openusd/)
[![Tauri](https://img.shields.io/badge/Tauri-2.12+-blue?logo=tauri&logoColor=white)](https://tauri.app/)
[![Svelte](https://img.shields.io/badge/Svelte-5.57+-ff3e00?logo=svelte&logoColor=white)](https://svelte.dev/)
[![Three.js](https://img.shields.io/badge/Three.js-0.183+-black?logo=three.js&logoColor=white)](https://threejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![GitHub profile](https://img.shields.io/badge/GitHub-ThomasByr-181717?logo=github&logoColor=white)](https://github.com/ThomasByr)

1. [Installation](#installation)
2. [Usage](#usage)
3. [Notes](#notes)

## Installation

### Pre-built binaries

> [!NOTE]
> You can download the latest release of USDBEE for **your system** from
> the [Releases](https://github.com/ThomasByr/usdbee/releases) page.

Quick notes:

- Linux AppImage: make it executable and run it (or install the `.deb` or `.rpm` package);
- MacOS: both Intel and Apple Silicon architectures are supported;
- Windows: a portable executable is also available alongside the `-setup.exe` and `.msi` installers.

### Updates (from v1.1.0 onwards)

**About → Check for Updates...** downloads and installs the latest release in place.
The download is verified against the public update key in `tauri.conf.json`.

- Linux: only the AppImage can update itself. Using `.deb` or `.rpm`? Re-download the package;
- MacOS: the build is not signed or notarized, so Gatekeeper may complain on the first launch;
- Windows: an installed copy updates itself. The portable executable is not an installable target.

### Building from source

To build USDBEE from source, make sure you have [Node.js](https://nodejs.org/)
(with npm - [fnm](https://github.com/Schniz/fnm) is recommended),
[Rust](https://www.rust-lang.org/tools/install) and
[Tauri prerequisites](https://tauri.app/start/prerequisites/) installed.

Then, clone the repository and run the following commands in the project directory:

```sh
npm install
npm run tauri:nobundle
```

This will create the application binary in the `src-tauri/target/release` directory.

Run the application with:

```sh
./src-tauri/target/release/usdbee
```

or

```ps1
& ./src-tauri/target/release/usdbee.exe
```

You can also run the application in development mode with:

```sh
npm run tauri dev
```

### npm scripts

Language scripts use `:ts` for the frontend/MCP TypeScript and JavaScript side and `:rs` for the Rust side.
A combined script runs `:ts` first and stops on the first failure.

| Script | What it runs |
| --- | --- |
| `npm run dev` | Vite dev server on port 1420 (used by `npm run tauri dev`) |
| `npm run build` | `build:ts` (`vite build`) then `build:rs` (`cargo build`); `tauri build` uses `build:ts` |
| `npm run test` (or `npm test`) | `test:ts` (`vitest run`) then `test:rs` (`cargo test`) |
| `npm run check` | `check:ts` (`svelte-check`) then `check:rs` (`cargo check`) |
| `npm run check:watch` | Watch frontend types with `svelte-check --watch` |
| `npm run format` | `format:ts` (`prettier --write src`) then `format:rs` (`cargo fmt`) |
| `npm run format:check` | Check formatting (`format:check:ts` then `format:check:rs`) |
| `npm run clippy` | `cargo clippy -- -D warnings` on the Rust crate (Rust-only lint) |
| `npm run validate` | `format:check`, then `check`, then `clippy`, then `test` |
| `npm run tauri:nobundle` | Release binary without installer bundles (`tauri build --no-bundle`) |
| `npm run probe -- <example>` | Run a Rust example from `src-tauri/examples/` |
| `npm run clean` | `clean:ts` (`rimraf build node_modules`) then `clean:rs` (`cargo clean`) |

Run a `:ts` or `:rs` script directly for one side only. Pass extra flags after `--`, for example
`npm run test:ts -- path/to/file.test.ts`. `npm run clean` also removes `src-tauri/target` via `cargo clean`,
and removes `node_modules`, so run `npm install` before building again after a full clean.

### Generating unsigned bundles for yourself

Bundles are located in `src-tauri/target/release/bundle`. Removing only the `"updater"` entry from
[tauri.conf.json](src-tauri/tauri.conf.json) is not enough: `lib.rs` registers `tauri_plugin_updater`
unconditionally, and the plugin requires the `plugins.updater` `pubkey` at startup. To build without
the updater, also remove or gate `tauri_plugin_updater` in `src-tauri/src/lib.rs`, the menu items
`about_check_updates` and `about_auto_check` and their handlers (`updater_prefs` calls), and
remove `updater:default` from `src-tauri/capabilities/default.json` if you remove the updater capability. Then build with:

```sh
npm run tauri bundle
```

or run the plain `npm run tauri build` command to build and bundle in one step.

## Usage

Run the application and click top-left "Open" button or use
<kbd><kbd>Ctrl</kbd>+<kbd>O</kbd></kbd> to load a USD file.
Click top-left "Export" button or press <kbd><kbd>Ctrl</kbd>+<kbd>E</kbd></kbd>
to export a render view of the current scene.

Navigate the 3D view with your keyboard and mouse. Check the "SETTINGS" tab to customize the controls.

To get the file used in the demo, you can use the
[Carbon Frame Bike](https://github.com/usd-wg/assets/tree/main/full_assets/CarbonFrameBike).

```sh
curl -L -o assets/CarbonFrameBike.usdz https://github.com/usd-wg/assets/raw/refs/heads/main/full_assets/CarbonFrameBike/CarbonFrameBike.usdz
```

Then open the `assets/CarbonFrameBike.usdz` file in USDBEE.

### Command line

```txt
usage: usdbee [-h] [-p x,y,z | --camera-position x,y,z] [-t x,y,z | --camera-target x,y,z] [-f fov | --camera-fov fov] [FILE...]
```

Pass one or more USD files to open them as tabs on startup.
The following options act on the free camera:

- `-p` / `--camera-position` sets the camera location
- `-t` / `--camera-target` sets the point it looks at, in world units
- `-f` / `--camera-fov` sets the field of view, in degrees

Both `-p` and `-t` take three numbers, comma or space separated.

```sh
./usdbee scene.usda
./usdbee -p 4,3,6 -t 0,0,0 -f 90 scene.usda other.usdz
./usdbee --camera-position 4 3 6 scene.usda
```

> [!Warning]
> On Windows release builds, the binary uses the GUI subsystem.<br>
> Nothing attaches a console: `-h` / `--help` prints nothing and a flag error exits with status 1 silently.

### Command palette

<kbd><kbd>Ctrl</kbd>+<kbd>P</kbd></kbd> (<kbd><kbd>Cmd</kbd>+<kbd>P</kbd></kbd> on macOS) opens the command palette.
This keybinding, and whether <kbd>Tab</kbd> runs the highlighted command, are set in SETTINGS under "Keybindings & Control".

## Notes

<details>
<summary>USD files</summary>

USDBEE understands `.usda`, `.usdc`, `.usd` and `.usdz` (unpacked to the temp cache on open). It renders polygon
meshes, basis and NURBS curves, points, spheres, point instancers, variants, skinning and animation, with PNG/JPEG,
EXR and GPU-native KTX2 textures and UDIM tiles on the diffuse slot. NURBS surfaces are not drawn, basis-compressed
KTX2 falls back to the material colour, and `.hdr` files are not sampled.

Native surface extraction reads `UsdPreviewSurface` inputs. `.mtlx` MaterialX documents bound to a
material are read with the bundled MaterialX WASM build, and `standard_surface` or `open_pbr_surface`
materials are mapped to preview surfaces on a best effort basis. Node types and inputs that cannot be
mapped are listed in an approximation notice, and `.mtlx` documents that cannot be read post a warning
notice. Notices appear as corner toasts and in the notification bell. MDL shaders are not rendered: a
scene that references one still opens, and its mesh draws without that material. Files the USD loader
skips as unsupported formats are reported in notifications as well.

</details>

<details>
<summary>Tauri Asset Sandboxing</summary>

`asset://` reads current through the assetProtocol scope in `tauri.conf.json`.
`**` covers every path except unix dot-directories (`~/.cache`, `~/.local/share`), which need their own `$LOCAL_DATA/**`-style entry.
Extraction stays under `std::env::temp_dir()/usdbee/cache`, so it needs nothing extra.

</details>

NVIDIA + WebKitGTK **fence leak** (Linux)

> [!Caution]
> On Linux with a proprietary NVIDIA driver, WebKitGTK 2.52 leaks GPU fence descriptors while a list scrolls.
> Ubuntu 24.04 and Linux Mint 22 ship that version.

`usdbee v1.2.2+` detects this combination at startup, on X11 only, and turns hardware compositing off for the webview.
Geometry, materials and playback do not change.

`Rendering > Hardware compositing` has three values:
`Auto (detect)` applies that decision,
`Force on` keeps hardware compositing, and
`Force off` always turns it off.
The change applies after a restart.

The Ubuntu bug is LP #2175515; the WebKit workaround is PR #81392 and is not in 2.52.
