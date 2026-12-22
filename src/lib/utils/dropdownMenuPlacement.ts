import { contentBoxBounds, fitDropdownMenu, type FitDropdownMenuResult } from "./dropdownMenuFit.js";

export type MenuPlacement = FitDropdownMenuResult;

const CLIPPING_OVERFLOW = new Set(["auto", "scroll", "hidden", "clip"]);

function toPixels(value: string): number {
  return Number.parseFloat(value) || 0;
}

function clipsContent(style: CSSStyleDeclaration): boolean {
  return CLIPPING_OVERFLOW.has(style.overflowX) || CLIPPING_OVERFLOW.has(style.overflowY);
}

function clippingContentBounds(anchor: HTMLElement): { left: number; right: number } {
  for (let node = anchor.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (!clipsContent(style)) continue;

    const borderLeft = toPixels(style.borderLeftWidth);
    const borderRight = toPixels(style.borderRightWidth);
    const rect = node.getBoundingClientRect();
    const scrollbarWidth = Math.max(0, node.offsetWidth - node.clientWidth - borderLeft - borderRight);

    return contentBoxBounds({
      left: rect.left,
      right: rect.right,
      borderLeft,
      borderRight,
      paddingLeft: toPixels(style.paddingLeft),
      paddingRight: toPixels(style.paddingRight),
      scrollbarWidth,
    });
  }

  return { left: 0, right: window.innerWidth };
}

export function measureMenuPlacement(root: HTMLElement, menu: HTMLElement): MenuPlacement | null {
  const triggerRect = root.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  if (triggerRect.width === 0 || menuRect.width === 0) return null;

  const bounds = clippingContentBounds(root);
  return fitDropdownMenu({
    triggerLeft: triggerRect.left,
    triggerRight: triggerRect.right,
    boundsLeft: bounds.left,
    boundsRight: bounds.right,
    desiredWidth: menuRect.width,
  });
}
