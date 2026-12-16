<script lang="ts">
  import Modal from "./Modal.svelte";
  import Icon from "./icons/Icon.svelte";
  import { stageState } from "$lib/stage/stageState.svelte";
  import type { VariantSetInfo } from "$lib/stage/types";

  let { onClose }: { onClose: () => void } = $props();

  // Pending submissions and backend errors keyed by prim path + variant set.
  let pending = $state<Record<string, boolean>>({});
  let errors = $state<Record<string, string | null>>({});

  type ModalOption = { value: string | null; label: string };

  function keyOf(path: string, setName: string): string {
    return `${path}\u0000${setName}`;
  }

  function optionsOf(set: VariantSetInfo): ModalOption[] {
    return [{ value: null, label: "(none)" }, ...set.options.map((value) => ({ value, label: value }))];
  }

  function selectedIndex(set: VariantSetInfo): number {
    const index = optionsOf(set).findIndex((option) => option.value === (set.authored_selection ?? null));
    return index >= 0 ? index : 0;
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

    let target: number | null = null;
    const findEnabled = (start: number, step: number) => {
      for (let i = 0; i < buttons.length; i++) {
        const candidate = (((start + step * i) % buttons.length) + buttons.length) % buttons.length;
        if (!buttons[candidate].disabled) return candidate;
      }
      return null;
    };
    if (key === "Home") target = findEnabled(0, 1);
    else if (key === "End") target = findEnabled(buttons.length - 1, -1);
    else target = findEnabled(index + (forward ? 1 : -1), forward ? 1 : -1);

    if (target === null) return;
    buttons[target].focus();
    if (target !== index) void choose(path, set, options[target].value);
  }

  async function choose(path: string, set: VariantSetInfo, selection: string | null) {
    const key = keyOf(path, set.name);
    if (pending[key]) return;
    pending[key] = true;
    errors[key] = null;
    try {
      errors[key] = await stageState.setVariantSelectionAt(path, set.name, selection);
    } finally {
      pending[key] = false;
    }
  }
</script>

<Modal title="Variants" contentClass="variant-modal-content" {onClose}>
  <button type="button" class="variant-modal-close" title="Close" aria-label="Close" onclick={onClose}>
    <Icon name="x" size={14} />
  </button>
  <div class="variant-modal-body">
    {#if stageState.variantInventory.length === 0}
      <p class="variant-modal-empty">This stage has no variant sets.</p>
    {:else}
      {#each stageState.variantInventory as entry (entry.path)}
        <section class="variant-modal-prim">
          <h4 class="variant-modal-path">{entry.path}</h4>
          {#each entry.sets as set (set.name)}
            {@const key = keyOf(entry.path, set.name)}
            {@const current = set.authored_selection ?? null}
            {@const options = optionsOf(set)}
            {@const activeIndex = selectedIndex(set)}
            <div class="variant-modal-set">
              <span class="variant-modal-set-name">{set.name}</span>
              <div class="variant-modal-options" role="radiogroup" aria-label={`${entry.path} ${set.name}`}>
                {#each options as option, index (option.value ?? "\u0000none")}
                  <button
                    type="button"
                    class="variant-modal-option"
                    class:selected={current === option.value}
                    role="radio"
                    aria-checked={current === option.value}
                    tabindex={activeIndex === index ? 0 : -1}
                    disabled={pending[key]}
                    onclick={() => void choose(entry.path, set, option.value)}
                    onkeydown={(event) => onOptionKeydown(event, entry.path, set, index, options)}
                  >
                    {#if current === option.value}
                      <span class="variant-modal-mark" aria-hidden="true"></span>
                    {/if}
                    <span>{option.label}</span>
                  </button>
                {/each}
              </div>
              {#if errors[key]}
                <span class="variant-modal-error" role="alert">{errors[key]}</span>
              {/if}
            </div>
          {/each}
        </section>
      {/each}
    {/if}
  </div>
</Modal>

<style>
  :global(.variant-modal-content) {
    position: relative;
    display: flex;
    flex-direction: column;
    width: min(620px, 90vw);
    max-width: 90vw;
    max-height: 85vh;
    padding: 0;
    overflow: hidden;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--control-border);
    border-radius: 8px;
    box-shadow: 0 10px 30px var(--shadow);
  }

  :global(.variant-modal-content > h3) {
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

  .variant-modal-body {
    flex: 1;
    min-height: 0;
    max-height: calc(85vh - 50px);
    overflow-y: auto;
    padding: 14px 18px 18px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .variant-modal-empty {
    margin: 0;
    color: var(--text-mid);
  }

  .variant-modal-path {
    margin: 0 0 8px;
    font-family: monospace;
    font-size: 0.82rem;
    color: var(--syntax-yellow);
    word-break: break-all;
  }

  .variant-modal-set {
    margin-bottom: 10px;
  }

  .variant-modal-set-name {
    display: block;
    margin-bottom: 4px;
    font-size: 0.78rem;
    color: var(--text-mid);
  }

  .variant-modal-options {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .variant-modal-option {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 5px 8px;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    color: var(--text);
    font: inherit;
    font-size: 0.84rem;
    text-align: left;
    cursor: pointer;
  }

  .variant-modal-option:hover:not(:disabled) {
    background: var(--control-bg-hover);
    color: var(--text-bright);
  }

  .variant-modal-option:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: -2px;
  }

  .variant-modal-option.selected {
    background: var(--control-bg);
    border-color: var(--control-border);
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
</style>
