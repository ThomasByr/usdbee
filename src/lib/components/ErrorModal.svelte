<script lang="ts">
  import Modal from "#lib/components/Modal.svelte";

  let { error, onClose } = $props<{ error?: string; onClose: () => void }>();
</script>

{#snippet actions()}
  <button class="reset-btn" onclick={onClose}>Close</button>
{/snippet}

<Modal title="Resolution Error Details" {onClose} {actions}>
  <div class="error-text">{error}</div>
</Modal>
