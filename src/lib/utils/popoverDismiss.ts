export interface PopoverDismissOptions {
  isInside: (target: Node) => boolean;
  onDismiss: () => void;
  onEscape?: () => void;
}

export function bindPopoverDismiss(options: PopoverDismissOptions): () => void {
  const onMouseDown = (event: MouseEvent) => {
    const target = event.target;
    if (target instanceof Node && options.isInside(target)) return;
    options.onDismiss();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    (options.onEscape ?? options.onDismiss)();
  };

  document.addEventListener("mousedown", onMouseDown);
  document.addEventListener("keydown", onKeyDown);
  return () => {
    document.removeEventListener("mousedown", onMouseDown);
    document.removeEventListener("keydown", onKeyDown);
  };
}
