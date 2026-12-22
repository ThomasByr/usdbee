<script module lang="ts">
  export interface DropdownOption {
    value: string | number;
    label: string;
    detail?: string;
    disabled?: boolean;
  }
</script>

<script lang="ts">
  import { tick } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import Icon from "./icons/Icon.svelte";
  import { bindPopoverDismiss } from "#lib/utils/popoverDismiss.js";
  import { contentBoxBounds, fitDropdownMenu } from "#lib/utils/dropdownMenuFit.js";

  let {
    value,
    options,
    onchange,
    ariaLabel,
    disabled = false,
    compact = false,
    ...rest
  }: {
    value: string | number;
    options: DropdownOption[];
    onchange?: (value: string | number) => void;
    ariaLabel: string;
    disabled?: boolean;
    compact?: boolean;
  } & Omit<HTMLAttributes<HTMLDivElement>, "onchange"> = $props();

  let open = $state(false);
  let rootEl = $state<HTMLDivElement | null>(null);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let optionEls = $state<HTMLButtonElement[]>([]);
  let alignRight = $state(false);
  let menuMaxWidth = $state<number | null>(null);

  const selected = $derived(options.find((option) => option.value === value));

  function enabledIndexes(): number[] {
    return options.flatMap((option, index) => (option.disabled ? [] : [index]));
  }

  function closeAndFocusTrigger(): void {
    open = false;
    triggerEl?.focus();
  }

  function selectOption(option: DropdownOption): void {
    if (option.disabled) return;
    open = false;
    onchange?.(option.value);
    triggerEl?.focus();
  }

  async function onTriggerKeydown(event: KeyboardEvent): Promise<void> {
    if (event.key === "Tab" && open) {
      event.preventDefault();
      closeAndFocusTrigger();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open = true;
    await tick();
    const indexes = enabledIndexes();
    const index = event.key === "ArrowDown" ? indexes[0] : indexes[indexes.length - 1];
    if (index !== undefined) optionEls[index]?.focus();
  }

  function onMenuKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeAndFocusTrigger();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      closeAndFocusTrigger();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    event.preventDefault();
    const indexes = enabledIndexes();
    if (indexes.length === 0) return;
    if (event.key === "Home") {
      optionEls[indexes[0]]?.focus();
      return;
    }
    if (event.key === "End") {
      optionEls[indexes[indexes.length - 1]]?.focus();
      return;
    }
    const current = indexes.indexOf(optionEls.indexOf(document.activeElement as HTMLButtonElement));
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next =
      current < 0
        ? step > 0
          ? indexes[0]
          : indexes[indexes.length - 1]
        : indexes[(current + step + indexes.length) % indexes.length];
    optionEls[next]?.focus();
  }

  $effect(() => {
    if (!open) return;
    return bindPopoverDismiss({
      isInside: (target) => rootEl?.contains(target) ?? false,
      onDismiss: () => (open = false),
      onEscape: () => closeAndFocusTrigger(),
    });
  });

  const CLIPPING_OVERFLOW = ["auto", "scroll", "hidden", "clip"];

  function findClipBounds(anchor: HTMLElement): { left: number; right: number } {
    let node = anchor.parentElement;
    while (node) {
      const style = getComputedStyle(node);
      if (CLIPPING_OVERFLOW.includes(style.overflowX) || CLIPPING_OVERFLOW.includes(style.overflowY)) {
        const rect = node.getBoundingClientRect();
        const borderLeft = parseFloat(style.borderLeftWidth) || 0;
        const borderRight = parseFloat(style.borderRightWidth) || 0;
        const paddingLeft = parseFloat(style.paddingLeft) || 0;
        const paddingRight = parseFloat(style.paddingRight) || 0;
        const scrollbarWidth = Math.max(0, node.offsetWidth - node.clientWidth - borderLeft - borderRight);
        return contentBoxBounds({
          left: rect.left,
          right: rect.right,
          borderLeft,
          borderRight,
          paddingLeft,
          paddingRight,
          scrollbarWidth,
        });
      }
      node = node.parentElement;
    }
    return { left: 0, right: window.innerWidth };
  }

  $effect(() => {
    if (!open) {
      alignRight = false;
      menuMaxWidth = null;
      return;
    }
    const root = rootEl;
    const menu = menuEl;
    if (!root || !menu) return;
    const triggerRect = root.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    if (triggerRect.width === 0 || menuRect.width === 0) return;
    const bounds = findClipBounds(root);
    const fit = fitDropdownMenu({
      triggerLeft: triggerRect.left,
      triggerRight: triggerRect.right,
      boundsLeft: bounds.left,
      boundsRight: bounds.right,
      desiredWidth: menuRect.width,
    });
    alignRight = fit.alignRight;
    menuMaxWidth = fit.maxWidth;
  });
</script>

<div {...rest} class="dropdown-root" class:compact bind:this={rootEl}>
  <button
    type="button"
    class="dropdown-trigger"
    bind:this={triggerEl}
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-label={ariaLabel}
    {disabled}
    onclick={() => {
      if (!disabled) open = !open;
    }}
    onkeydown={onTriggerKeydown}
  >
    <span class="dropdown-text">
      <span class="dropdown-name">{selected?.label ?? ""}</span>
      {#if selected?.detail}
        <span class="dropdown-detail">{selected.detail}</span>
      {/if}
    </span>
    <span class="dropdown-caret" aria-hidden="true">
      <Icon name="chevron-down" size={compact ? 12 : 14} />
    </span>
  </button>
  {#if open}
    <div
      class="dropdown-menu"
      class:align-right={alignRight}
      style:max-width={menuMaxWidth !== null ? `${menuMaxWidth}px` : null}
      role="listbox"
      aria-label={ariaLabel}
      tabindex="-1"
      bind:this={menuEl}
      onkeydown={onMenuKeydown}
    >
      {#each options as option, index (option.value)}
        <button
          type="button"
          role="option"
          class="dropdown-option"
          class:selected={option.value === value}
          aria-selected={option.value === value}
          data-value={String(option.value)}
          disabled={option.disabled}
          bind:this={optionEls[index]}
          onclick={() => selectOption(option)}
        >
          <span class="dropdown-name">{option.label}</span>
          {#if option.detail}
            <span class="dropdown-detail">{option.detail}</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .dropdown-root {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    width: 100%;
  }

  .dropdown-trigger {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
    width: 100%;
    padding: 6px 8px;
    background: var(--control-bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .dropdown-root.compact .dropdown-trigger {
    padding: 2px 4px;
    font-size: 11px;
  }

  .dropdown-trigger:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .dropdown-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .dropdown-name,
  .dropdown-detail {
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .dropdown-name {
    font-size: 13px;
  }

  .dropdown-root.compact .dropdown-name {
    font-size: 11px;
  }

  .dropdown-detail {
    font-size: 11px;
    color: var(--text-dim);
  }

  .dropdown-caret {
    display: flex;
    align-items: center;
    flex: none;
    color: var(--text-dim);
  }

  .dropdown-menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: auto;
    box-sizing: border-box;
    width: max-content;
    min-width: 100%;
    max-width: calc(100vw - 16px);
    z-index: 50;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    max-height: 240px;
    overflow-y: auto;
    background: var(--panel);
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    box-shadow: 0 4px 12px var(--shadow);
  }

  .dropdown-menu.align-right {
    left: auto;
    right: 0;
  }

  .dropdown-option {
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 100%;
    padding: 6px 8px;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
    cursor: pointer;
  }

  .dropdown-root.compact .dropdown-option {
    padding: 4px 6px;
  }

  .dropdown-option:hover,
  .dropdown-option:focus-visible {
    background: var(--control-bg-active);
  }

  .dropdown-option.selected {
    background: var(--control-bg-hover);
  }

  .dropdown-option:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
