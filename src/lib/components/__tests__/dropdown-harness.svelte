<script lang="ts">
  import Dropdown from "../Dropdown.svelte";

  let {
    initial = "a",
    options,
    onchange,
    onvalue,
    ariaLabel = "Choice",
    disabled = false,
    compact = false,
  }: {
    initial?: string | number;
    options: { value: string | number; label: string; detail?: string; disabled?: boolean }[];
    onchange?: (value: string | number) => void;
    onvalue?: (value: string | number) => void;
    ariaLabel?: string;
    disabled?: boolean;
    compact?: boolean;
  } = $props();

  // svelte-ignore state_referenced_locally
  let value = $state(initial);

  $effect(() => {
    onvalue?.(value);
  });

  function handleChange(next: string | number) {
    onchange?.(next);
    value = next;
  }
</script>

<Dropdown {value} {options} onchange={handleChange} {ariaLabel} {disabled} {compact} />
