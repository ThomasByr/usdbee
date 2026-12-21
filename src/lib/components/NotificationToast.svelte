<script lang="ts">
  import { notificationStore } from "#lib/notifications/notificationStore.svelte.js";

  // Corner stack of the live notices. It never dismisses anything by itself:
  // the store's lifetimes do, and this component only reports the pointer.
  // The stack is always in the DOM so the live region exists before its first
  // content: a region created with its first message is commonly missed.
</script>

<div class="notice-stack" role="status" aria-live="polite">
  {#each notificationStore.toasts as notice (notice.id)}
    <div
      class="notice-toast"
      class:is-warning={notice.kind === "warning"}
      class:is-error={notice.kind === "error"}
      role="group"
      onmouseenter={() => notificationStore.pause(notice.id)}
      onmouseleave={() => notificationStore.resume(notice.id)}
    >
      <span class="notice-text">{notice.text}</span>
      {#if notice.count > 1}
        <span class="notice-count" title="Repeated {notice.count} times">{notice.count}</span>
      {/if}
      <button
        class="notice-close"
        aria-label="Dismiss notification"
        title="Dismiss"
        onclick={() => notificationStore.dismiss(notice.id)}
      >
        &#215;
      </button>
    </div>
  {/each}
</div>

<style>
  /* Bottom-right, stacking upward: the DOM is newest-first, so column-reverse
     paints the newest card at the bottom, next to the corner. */
  .notice-stack {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 30;
    display: flex;
    flex-direction: column-reverse;
    gap: 8px;
    /* The stack must never swallow viewport clicks; the cards take their own. */
    pointer-events: none;
  }

  .notice-toast {
    position: relative;
    pointer-events: auto;
    display: flex;
    align-items: flex-start;
    gap: 8px;
    width: min(380px, calc(100vw - 32px));
    /* Right padding clears the absolutely placed close button. */
    padding: 8px 30px 8px 12px;
    border-radius: 6px;
    border: 1px solid var(--border);
    border-left: 3px solid var(--text-dim);
    background: var(--panel);
    color: var(--text-bright);
    font-size: 12px;
    line-height: 1.4;
    box-shadow: 0 2px 8px var(--shadow);
  }

  .notice-toast.is-warning {
    border-left-color: var(--warning);
  }

  .notice-toast.is-error {
    border-left-color: var(--danger);
  }

  .notice-text {
    /* Long paths wrap instead of widening the card. */
    overflow-wrap: anywhere;
  }

  .notice-count {
    flex: none;
    align-self: center;
    padding: 0 5px;
    border-radius: 8px;
    background: var(--control-bg);
    color: var(--text-bright);
    font-size: 11px;
  }

  .notice-count::before {
    content: "\00d7";
    margin-right: 1px;
  }

  .notice-close {
    position: absolute;
    top: 4px;
    right: 4px;
    padding: 2px 6px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--text-dim);
    font-size: 13px;
    line-height: 1;
    cursor: pointer;
  }

  .notice-close:hover {
    background: var(--row-hover);
    color: var(--text-bright);
  }
</style>
