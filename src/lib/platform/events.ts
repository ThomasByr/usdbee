// Tauri event gateway: the 10 app event names (usd-* / open-*) plus webview drag-drop.
// Handlers are passed straight to listen so they keep receiving the { payload } envelope.
import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";

export const onUsdLoadStart = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("usd-load-start", handler);
export const onUsdLoadProgress = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("usd-load-progress", handler);
export const onUsdSceneLoaded = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("usd-scene-loaded", handler);
export const onUsdStageOpened = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("usd-stage-opened", handler);
export const onUsdLoadError = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("usd-load-error", handler);
export const onUsdLoadRefused = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("usd-load-refused", handler);
export const onUsdStageChanged = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("usd-stage-changed", handler);
export const onOpenAbout = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("open-about", handler);
export const onOpenSaveDialog = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("open-save-dialog", handler);
export const onOpenExportModal = <T = any>(handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>("open-export-modal", handler);

export function listenDragDrop(handler: (event: { payload: DragDropEvent }) => void): Promise<UnlistenFn> {
  return getCurrentWebview().onDragDropEvent(handler);
}
