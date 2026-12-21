<script lang="ts">
  import { notificationStore } from "#lib/notifications/notificationStore.svelte.js";

  // The history behind the corner toasts: a badge with the session's notice
  // count and the full list, newest first. It is the only surface that keeps
  // an expired notice reachable.
  let open = $state(false);
  let root = $state<HTMLElement | null>(null);

  // A new stage clears the history, so an open panel has nothing left to show.
  const visible = $derived(notificationStore.bellCount > 0);
  const isOpen = $derived(open && visible);

  $effect(() => {
    if (!isOpen) return;
    const onDown = (event: MouseEvent) => {
      if (root?.contains(event.target as Node)) return;
      open = false;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      open = false;
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  });
</script>

<div class="notice-bell-wrap" bind:this={root}>
  <button
    class="notice-bell"
    class:active={isOpen}
    disabled={!visible}
    aria-label="Notifications ({notificationStore.bellCount})"
    aria-expanded={isOpen}
    title={visible ? "Session notifications" : "No notifications"}
    onclick={() => (open = !open)}
  >
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
      <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
    </svg>
    {#if visible}
      <span class="notice-badge">{notificationStore.bellCount}</span>
    {/if}
  </button>

  {#if isOpen}
    <div class="notice-panel" role="dialog" aria-label="Notifications">
      <button class="notice-close-all" onclick={() => notificationStore.clearAll()}>Close all</button>
      <ul class="notice-list">
        {#each notificationStore.history as notice (notice.id)}
          <li
            class="notice-entry"
            class:is-warning={notice.kind === "warning"}
            class:is-error={notice.kind === "error"}
          >
            <span class="notice-entry-text">{notice.text}</span>
            {#if notice.count > 1}
              <span class="notice-count" title="Repeated {notice.count} times">{notice.count}</span>
            {/if}
            <button
              class="notice-entry-close"
              aria-label="Dismiss notification"
              title="Dismiss"
              onclick={() => notificationStore.dismiss(notice.id)}
            >
              &#215;
            </button>
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</div>

<style>
  .notice-bell-wrap {
    position: relative;
    display: flex;
    align-items: center;
    margin-left: auto;
  }

  .notice-bell {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    background: transparent;
    border: none;
    border-radius: 4px;
    color: var(--text-dim);
    font-size: 11px;
    cursor: pointer;
  }

  .notice-bell:hover:not(:disabled),
  .notice-bell.active {
    background: var(--row-hover);
    color: var(--text);
  }

  .notice-bell:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .notice-badge {
    min-width: 14px;
    padding: 0 4px;
    border-radius: 7px;
    background: var(--control-bg);
    color: var(--text-bright);
    font-size: 10px;
    text-align: center;
  }

  .notice-panel {
    position: absolute;
    top: 100%;
    right: 0;
    /* Above the in-app overlays (20/30) and, with the perf readout demoted in
       RendererKit, below the command palette and modal overlays. */
    z-index: 40;
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: min(420px, calc(100vw - 32px));
    /* A long session scrolls instead of covering the window. */
    max-height: 40vh;
    padding: 8px;
    border-radius: 6px;
    border: 1px solid var(--control-border);
    background: var(--panel);
    box-shadow: 0 4px 12px var(--shadow);
  }

  .notice-close-all {
    align-self: flex-end;
    flex: none;
    padding: 2px 8px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg);
    color: var(--text-bright);
    font-size: 11px;
    cursor: pointer;
  }

  .notice-close-all:hover {
    background: var(--row-hover);
  }

  .notice-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }

  .notice-entry {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    padding: 4px 0 4px 8px;
    border-left: 2px solid var(--text-dim);
    color: var(--text-body);
    font-size: 12px;
    line-height: 1.4;
  }

  .notice-entry.is-warning {
    border-left-color: var(--warning);
  }

  .notice-entry.is-error {
    border-left-color: var(--danger);
  }

  .notice-entry-text {
    /* A flex item refuses to shrink below its content without these two, and
       the long MaterialX line then runs past the panel's right edge. */
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .notice-count {
    flex: none;
    padding: 0 5px;
    border-radius: 8px;
    background: var(--control-bg);
    color: var(--text-bright);
    font-size: 10px;
  }

  .notice-count::before {
    content: "\00d7";
    margin-right: 1px;
  }

  .notice-entry-close {
    flex: none;
    margin-left: auto;
    padding: 0 5px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--text-faint);
    font-size: 12px;
    line-height: 1.2;
    cursor: pointer;
  }

  .notice-entry-close:hover {
    background: var(--row-hover);
    color: var(--danger);
  }
</style>
