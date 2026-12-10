<script lang="ts">
  import Modal from "$lib/components/Modal.svelte";

  let { error, onClose } = $props<{ error?: string; onClose: () => void }>();
</script>

<Modal title="Resolution Error Details" {onClose}>
  <div class="error-text">{error}</div>
  <button class="close-btn" onclick={onClose}>Close</button>
</Modal>
