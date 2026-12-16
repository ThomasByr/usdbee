<script lang="ts">
  import { untrack } from "svelte";
  import SliderField from "../SliderField.svelte";

  let {
    initial,
    caption,
    min,
    max,
    step,
    defaultValue,
    valueText,
    encode,
    decode,
    oncommit,
    onvalue,
  }: {
    initial: number;
    caption: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    valueText?: string;
    encode?: (value: number) => number;
    decode?: (slider: number) => number;
    oncommit?: () => void;
    onvalue?: (value: number) => void;
  } = $props();

  let value = $state(untrack(() => initial));

  $effect(() => {
    onvalue?.(value);
  });
</script>

<SliderField
  {caption}
  bind:value
  {min}
  {max}
  {step}
  {defaultValue}
  {valueText}
  {encode}
  {decode}
  {oncommit}
/>
