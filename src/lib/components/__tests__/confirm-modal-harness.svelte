<script lang="ts">
  import ConfirmModal from "../ConfirmModal.svelte";

  let { onCancel, onConfirm } = $props<{
    onCancel: () => void;
    onConfirm: () => void;
  }>();
</script>

<ConfirmModal title="Confirm title" confirmLabel="Do it" danger {onCancel} {onConfirm}>
  <p>Confirm body text</p>
</ConfirmModal>
