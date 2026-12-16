<script lang="ts">
  import Icon from "./icons/Icon.svelte";

  let {
    caption,
    value = $bindable(),
    min,
    max,
    step,
    defaultValue,
    valueText,
    encode = (v: number) => v,
    decode = (v: number) => v,
    oncommit,
  }: {
    caption: string;
    value: number;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    valueText?: string;
    encode?: (value: number) => number;
    decode?: (slider: number) => number;
    oncommit?: () => void;
  } = $props();

  const id = $props.id();
  const display = $derived(valueText ?? String(value));

  function onInput(event: Event) {
    value = decode(Number((event.currentTarget as HTMLInputElement).value));
  }

  function reset() {
    value = defaultValue;
    oncommit?.();
  }
</script>

<div class="slider-field">
  <div class="slider-header">
    <label for={id}>{caption}: {display}</label>
    <button
      type="button"
      class="slider-reset"
      title="Reset to defaults"
      aria-label={`Reset ${caption} to default`}
      onclick={reset}
    >
      <Icon name="reset" size={12} />
    </button>
  </div>
  <input
    {id}
    type="range"
    class="slider"
    {min}
    {max}
    {step}
    value={encode(value)}
    oninput={onInput}
    onchange={oncommit}
  />
</div>

<style>
  .slider-field {
    display: flex;
    flex-direction: column;
    width: 100%;
  }

  .slider-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .slider-reset {
    display: flex;
    align-items: center;
    background: none;
    border: none;
    padding: 2px;
    color: var(--text-dim);
    cursor: pointer;
  }

  .slider-reset:hover {
    color: var(--text-bright);
  }
</style>
