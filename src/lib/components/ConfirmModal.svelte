<script lang="ts">
  import type { Snippet } from "svelte";
  import Modal from "#lib/components/Modal.svelte";

  let {
    title,
    cancelLabel = "Cancel",
    confirmLabel,
    danger = false,
    onCancel,
    onConfirm,
    children,
  }: {
    title: string;
    cancelLabel?: string;
    confirmLabel: string;
    danger?: boolean;
    onCancel: () => void;
    onConfirm: () => void;
    children?: Snippet;
  } = $props();
</script>

{#snippet actions()}
  <button class="reset-btn" onclick={onCancel}>{cancelLabel}</button>
  <button class="primary-btn" class:danger onclick={onConfirm}>{confirmLabel}</button>
{/snippet}

<Modal {title} onClose={onCancel} closeOnBackdrop={false} {actions}>
  {@render children?.()}
</Modal>
