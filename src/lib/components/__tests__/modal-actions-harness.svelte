<script lang="ts">
  // Test-only fixture: a Modal with an actions snippet and a disabled leading
  // control so the initial focus must skip it.
  import Modal from "../Modal.svelte";

  let { onClose, onAction } = $props<{
    onClose: () => void;
    onAction: () => void;
  }>();
</script>

{#snippet actions()}
  <button class="reset-btn" onclick={onAction}>Action</button>
{/snippet}

<Modal title="Actions modal" {onClose} {actions}>
  <button disabled>Disabled first</button>
  <button data-testid="enabled-second">Enabled second</button>
</Modal>
