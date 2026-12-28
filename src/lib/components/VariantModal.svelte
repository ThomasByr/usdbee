<script module lang="ts">
  let modalCounter = 0;
</script>

<script lang="ts">
  import Modal from "./Modal.svelte";
  import Icon from "./icons/Icon.svelte";
  import { stageState } from "#lib/stage/stageState.svelte.js";
  import type { VariantSetInfo } from "#lib/stage/types.js";
  import {
    buildVisiblePrims,
    isExpanded,
    keyOf,
    nextOptionIndex,
    optionsOf,
    resetOverridesOnFilterChange,
    selectedIndex,
    toggleSection,
    type ModalOption,
  } from "#lib/stage/variantFilter.js";
  import { createVariantState } from "./variantState.svelte.js";

  let { onClose }: { onClose: () => void } = $props();

  const variantActions = createVariantState({
    setVariantSelectionAt: (path, setName, selection) =>
      stageState.setVariantSelectionAt(path, setName, selection),
    resetVariantPrim: (path) => stageState.resetVariantPrim(path),
    resetAllVariants: () => stageState.resetAllVariants(),
  });
  let filter = $state("");
  let expandedOverrides = $state<Record<string, boolean>>({});
  const modalId = ++modalCounter;

  let query = $derived(filter.trim().toLowerCase());
  let visiblePrims = $derived(buildVisiblePrims(stageState.variantInventory, filter));

  function onFilterInput(event: Event) {
    const value = (event.currentTarget as HTMLInputElement).value;
    expandedOverrides = resetOverridesOnFilterChange(expandedOverrides, query, value);
    filter = value;
  }

  function sectionId(index: number): string {
    return `variant-section-${modalId}-${index}`;
  }

  function onOptionKeydown(
    event: KeyboardEvent,
    path: string,
    set: VariantSetInfo,
    index: number,
    options: ModalOption[],
  ) {
    const { key } = event;
    const forward = key === "ArrowDown" || key === "ArrowRight";
    const backward = key === "ArrowUp" || key === "ArrowLeft";
    if (!forward && !backward && key !== "Home" && key !== "End") return;
    const group = (event.currentTarget as HTMLElement).closest('[role="radiogroup"]');
    const buttons = group ? [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')] : [];
    if (buttons.length !== options.length) return;
    event.preventDefault();

    const target = nextOptionIndex(key, index, buttons.length, (i) => buttons[i].disabled);
    if (target === null) return;
    buttons[target].focus();
    if (target !== index) void variantActions.choose(path, set, options[target].value);
  }
</script>

<Modal title="Variants" contentClass="variant-modal-content" {onClose}>
  <button type="button" class="variant-modal-close" title="Close" aria-label="Close" onclick={onClose}>
    <Icon name="x" size={14} />
  </button>
  <div class="variant-modal-filter">
    {#if stageState.variantInventory.length > 0}
      <input
        type="text"
        class="variant-modal-filter-input"
        aria-label="Filter prims or variants"
        placeholder="Filter prims or variants..."
        value={filter}
        oninput={onFilterInput}
      />
    {/if}
    <button
      type="button"
      class="variant-modal-reset-all"
      title="Reset all variants to defaults"
      aria-label="Reset all variants to defaults"
      disabled={variantActions.resetting || !stageState.hasVariantOverrides()}
      onclick={() => void variantActions.resetAll()}
    >
      <Icon name="reset" size={13} />
      <span>Reset all</span>
    </button>
  </div>
  <div class="variant-modal-body">
    {#if variantActions.resetError}
      <p class="variant-modal-error variant-modal-reset-error" role="alert">{variantActions.resetError}</p>
    {/if}
    {#if stageState.variantInventory.length === 0}
      <p class="variant-modal-empty">This stage has no variant sets.</p>
    {:else if visiblePrims.length === 0}
      <p class="variant-modal-empty">No matching prims or variants.</p>
    {:else}
      {#each visiblePrims as prim, primIndex (prim.path)}
        {@const expanded = isExpanded(prim.path, query, expandedOverrides)}
        {@const regionId = sectionId(primIndex)}
        <section class="variant-modal-prim">
          <h4 class="variant-modal-prim-heading">
            <button
              type="button"
              class="variant-modal-prim-toggle"
              aria-expanded={expanded}
              aria-controls={regionId}
              onclick={() => (expandedOverrides = toggleSection(prim.path, query, expandedOverrides))}
            >
              <span class="variant-modal-chevron" class:expanded aria-hidden="true">▸</span>
              <span class="variant-modal-path">{prim.path}</span>
            </button>
            <button
              type="button"
              class="variant-modal-prim-reset"
              title={`Reset ${prim.path} to defaults`}
              aria-label={`Reset ${prim.path} to defaults`}
              disabled={variantActions.resetting || !stageState.isVariantPrimOverridden(prim.path)}
              onclick={() => void variantActions.resetPrim(prim.path)}
            >
              <Icon name="reset" size={13} />
            </button>
          </h4>
          <div
            class="variant-modal-sets"
            id={regionId}
            role="region"
            aria-label={prim.path}
            hidden={!expanded}
          >
            {#each prim.sets as { set, options } (set.name)}
              {@const key = keyOf(prim.path, set.name)}
              {@const current = set.authored_selection ?? null}
              {@const activeIndex = selectedIndex(options, set)}
              <div class="variant-modal-set">
                <span class="variant-modal-set-name">{set.name}</span>
                <div class="variant-modal-options" role="radiogroup" aria-label={`${prim.path} ${set.name}`}>
                  {#each options as option, index (option.value ?? "\u0000none")}
                    <button
                      type="button"
                      class="variant-modal-option"
                      class:selected={current === option.value}
                      role="radio"
                      aria-checked={current === option.value}
                      tabindex={activeIndex === index ? 0 : -1}
                      disabled={variantActions.pending[key]}
                      onclick={() => void variantActions.choose(prim.path, set, option.value)}
                      onkeydown={(event) => onOptionKeydown(event, prim.path, set, index, options)}
                    >
                      {#if current === option.value}
                        <span class="variant-modal-mark" aria-hidden="true"></span>
                      {/if}
                      <span>{option.label}</span>
                    </button>
                  {/each}
                </div>
                {#if variantActions.errors[key]}
                  <span class="variant-modal-error" role="alert">{variantActions.errors[key]}</span>
                {/if}
              </div>
            {/each}
          </div>
        </section>
      {/each}
    {/if}
  </div>
</Modal>

<style>
  :global(.modal-content.variant-modal-content) {
    position: relative;
    display: flex;
    flex-direction: column;
    width: min(620px, 90vw);
    max-width: 90vw;
    max-height: 80vh;
    padding: 0;
    overflow: hidden;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--control-border);
    border-radius: 8px;
    box-shadow: 0 10px 30px var(--shadow);
  }

  :global(.variant-modal-content > h3) {
    flex-shrink: 0;
    margin: 0;
    padding: 14px 44px 14px 18px;
    border-bottom: 1px solid var(--border);
    background: var(--panel);
    color: var(--text-strong);
    font-size: 1rem;
  }

  .variant-modal-close {
    position: absolute;
    top: 9px;
    right: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    background: transparent;
    border: none;
    border-radius: 4px;
    color: var(--text-mid);
    cursor: pointer;
  }

  .variant-modal-close:hover {
    background: var(--control-bg-hover);
    color: var(--text-bright);
  }

  .variant-modal-close:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: 1px;
  }

  .variant-modal-filter {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    padding: 10px 18px;
    border-bottom: 1px solid var(--border);
    background: var(--panel);
  }

  .variant-modal-filter-input {
    flex: 1 1 auto;
    min-width: 0;
    box-sizing: border-box;
    padding: 6px 10px;
    background: var(--bg);
    border: 1px solid var(--control-border);
    border-radius: 4px;
    color: var(--text);
    font: inherit;
    font-size: 0.84rem;
  }

  .variant-modal-reset-all {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    padding: 5px 9px;
    background: var(--control-bg);
    border: 1px solid var(--control-border);
    border-radius: 4px;
    color: var(--text);
    font: inherit;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .variant-modal-reset-all:hover:not(:disabled) {
    background: var(--control-bg-hover);
    border-color: var(--border-strong);
    color: var(--text-bright);
  }

  .variant-modal-reset-all:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: 1px;
  }

  .variant-modal-reset-all:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .variant-modal-filter-input::placeholder {
    color: var(--text-mid);
  }

  .variant-modal-filter-input:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: 1px;
  }

  .variant-modal-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .variant-modal-body > * {
    flex-shrink: 0;
  }

  .variant-modal-body::-webkit-scrollbar {
    width: 10px;
  }

  .variant-modal-body::-webkit-scrollbar-track {
    background: var(--bg-sunken);
  }

  .variant-modal-body::-webkit-scrollbar-thumb {
    background: var(--border-strong);
    border: 2px solid var(--bg-sunken);
    border-radius: 5px;
  }

  .variant-modal-body::-webkit-scrollbar-thumb:hover {
    background: var(--border-heavy);
  }

  .variant-modal-empty {
    margin: 0;
    color: var(--text-mid);
  }

  .variant-modal-prim {
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--panel);
    overflow: hidden;
  }

  .variant-modal-prim-heading {
    display: flex;
    align-items: center;
    margin: 0;
  }

  .variant-modal-prim-heading:has(.variant-modal-prim-toggle[aria-expanded="true"]) {
    border-bottom: 1px solid var(--border);
  }

  .variant-modal-prim-toggle {
    display: flex;
    flex: 1 1 auto;
    min-width: 0;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: transparent;
    border: none;
    color: var(--text-strong);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .variant-modal-prim-toggle:hover {
    background: var(--row-hover);
    color: var(--text-bright);
  }

  .variant-modal-prim-toggle:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: -2px;
  }

  .variant-modal-prim-reset {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    margin-right: 8px;
    padding: 0;
    background: transparent;
    border: none;
    border-radius: 4px;
    color: var(--text-mid);
    cursor: pointer;
  }

  .variant-modal-prim-reset:hover:not(:disabled) {
    background: var(--control-bg-hover);
    color: var(--text-bright);
  }

  .variant-modal-prim-reset:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: 1px;
  }

  .variant-modal-prim-reset:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .variant-modal-chevron {
    display: inline-flex;
    justify-content: center;
    width: 12px;
    flex-shrink: 0;
    color: var(--text-mid);
    transition: transform 120ms ease;
  }

  .variant-modal-chevron.expanded {
    transform: rotate(90deg);
  }

  .variant-modal-path {
    font-family: var(--font-mono);
    font-size: 0.82rem;
    color: var(--syntax-yellow);
    word-break: break-all;
  }

  .variant-modal-sets {
    padding: 10px 12px 2px;
  }

  .variant-modal-set {
    margin-bottom: 12px;
  }

  .variant-modal-set-name {
    display: block;
    margin-bottom: 6px;
    font-size: 0.78rem;
    color: var(--text-mid);
  }

  .variant-modal-options {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .variant-modal-option {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: auto;
    padding: 4px 10px;
    background: var(--control-bg);
    border: 1px solid var(--control-border);
    border-radius: 4px;
    color: var(--text);
    font: inherit;
    font-size: 0.82rem;
    text-align: left;
    cursor: pointer;
  }

  .variant-modal-option:hover:not(:disabled) {
    background: var(--control-bg-hover);
    border-color: var(--border-strong);
    color: var(--text-bright);
  }

  .variant-modal-option.selected:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent) 30%, var(--bg));
    border-color: var(--accent);
    color: var(--text-bright);
  }

  .variant-modal-option:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: 1px;
  }

  .variant-modal-option.selected {
    background: var(--control-bg-active);
    background: color-mix(in srgb, var(--accent) 22%, var(--bg));
    border-color: var(--accent);
    color: var(--text-bright);
  }

  .variant-modal-option:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .variant-modal-mark {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
    flex-shrink: 0;
  }

  .variant-modal-error {
    display: block;
    margin-top: 4px;
    font-size: 0.78rem;
    color: var(--danger-muted);
    white-space: pre-wrap;
    word-break: break-word;
  }

  .variant-modal-reset-error {
    margin: 0;
  }
</style>
