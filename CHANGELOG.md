# Changelog

Manually curated changelog.

Automatic cliff entries are in the [release page](https://github.com/ThomasByr/usdbee/releases).

Versions absent from this file -- but that are released, only fix minor inconveniences.

## [Unreleased]

- Dropped SvelteKit (but kept svelte) [-0]
- (Multi)Mesh selection in render view while holding mod key [-1]

## [1.4.5] - 2026-12-25

- UsdAudio support

## [1.4.4] - 2026-12-25

- Lower idle CPU/GPU usage
- Faster scene loading, lower memory

## [1.4.3] - 2026-12-24

- Native H.264 MP4 export

## [1.4.0] - 2026-12-22

- MTLX translation layer [WIP]
- Variant switching
- GPU preference in some Windows cases

## [1.3.0] - 2026-12-09

- Bump `openusd` rust from `0.8.0` to `0.9.0`
  - Light skinning support
  - Performance boost under `mmap`-based file access
- Pin MSRV to `1.96`

## [1.2.3] - 2026-12-01

- Mark shaders as unsupported rather than throwing a generic error

## [1.2.2] - 2026-11-27

- Discovered NVIDIA/WebKitGTK fence-leak
- Detect some affected configurations and disable hardware compositing in those cases

## [1.2.0] - 2026-11-25

- Tessellation & Widen material rendering support

## [1.1.0] - 2026-11-24

- Updater plugin and associated modal

## [1.0.0] - 2026-11-17

- Bump `openusd` rust from `0.1.4` to `0.8.0`
- Heavy lifting done in rust instead of JS
- Command Palette & MCP
- Tab support
- Gizmo to move/rotate/scale selected prims in the hierarchy tree
