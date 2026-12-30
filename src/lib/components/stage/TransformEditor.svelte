<script lang="ts">
  import { stageState } from "#lib/stage/stageState.svelte.js";
  import type { AttributeInfo } from "#lib/stage/types.js";
  import { renderState } from "#lib/render/renderState.svelte.js";
  import { transformWriteTime } from "#lib/render/xformOps.js";
  import {
    buildTransformRows,
    parseTransformRowInput,
    rowValuePayload,
    type TransformEditorRow,
  } from "./transformEditModel.js";

  // Transform-op editors: per-component fields for every supported xform op
  // in the prim's stack. Commit contract mirrors AttributeEditor: Enter/blur
  // commit, failed commits keep the draft, a failed or successful Enter
  // commit swallows the immediate follow-up blur.
  let { attributes }: { attributes: AttributeInfo[] } = $props();

  // Only ops the prim's xformOpOrder actually lists take effect in the
  // composed transform; an authored-but-not-in-order op would commit with
  // no visible change, so it gets no editor row.
  const order = $derived.by(() => {
    const attr = attributes.find((a) => a.name === "xformOpOrder");
    return attr && Array.isArray(attr.value.data) ? (attr.value.data as string[]) : null;
  });

  const rows = $derived(buildTransformRows(order ?? [], attributes));

  let drafts = $state<Record<string, string[]>>({});
  let errors = $state<Record<string, string | null>>({});
  let suppressNextBlur = $state<Record<string, boolean>>({});

  // Sync drafts on every details refresh (a successful commit refreshes
  // details and rewrites all fields; a failed one keeps the draft).
  $effect(() => {
    for (const row of rows) {
      drafts[row.attrName] = row.values.map(String);
      errors[row.attrName] = null;
    }
  });

  function labelsFor(row: TransformEditorRow): string[] {
    if (row.kind === "quat4") return ["w", "x", "y", "z"];
    if (row.kind === "scalar") return ["value"];
    return ["x", "y", "z"];
  }

  function setDraft(row: TransformEditorRow, axis: number, text: string) {
    const draft = drafts[row.attrName] ? [...drafts[row.attrName]] : row.values.map(String);
    draft[axis] = text;
    drafts[row.attrName] = draft;
  }

  async function commit(row: TransformEditorRow, axis: number, fromBlur: boolean) {
    const key = row.attrName;
    if (fromBlur && suppressNextBlur[key]) {
      suppressNextBlur[key] = false;
      return;
    }
    const parsed = parseTransformRowInput(drafts[key]?.[axis] ?? "", 1)?.[0];
    if (parsed === undefined) {
      errors[key] = "not a number";
      suppressNextBlur[key] = true;
      return;
    }
    const next = row.values.slice();
    next[axis] = parsed;
    if (row.readable && next.every((value, i) => value === row.values[i])) {
      errors[key] = null;
      return;
    }
    const payload = rowValuePayload(row, next);
    if (!payload) {
      errors[key] = "not a number";
      suppressNextBlur[key] = true;
      return;
    }
    const time = transformWriteTime(renderState.hasAnimated, renderState.time ?? 0, "auto");
    errors[key] = await stageState.setAttributeValue(row.attrName, payload, time);
    if (!fromBlur || errors[key] !== null) suppressNextBlur[key] = true;
  }
</script>

{#if rows.length > 0}
  <div class="inspector-section">
    <h4>Transform Ops</h4>
    {#each rows as row (row.attrName)}
      <div class="transform-op-row">
        <span class="transform-op-name" title={row.attrName}>{row.label}</span>
        <span class="transform-fields">
          {#each labelsFor(row) as label, axis (label)}
            <input
              class="transform-input"
              class:value-error={errors[row.attrName] != null}
              type="text"
              inputmode="decimal"
              value={drafts[row.attrName]?.[axis] ?? ""}
              aria-label="{row.label} {label}"
              title={row.readable ? `${row.attrName}.${label}` : "Value not readable at current time"}
              disabled={!row.readable}
              onfocus={() => (suppressNextBlur[row.attrName] = false)}
              oninput={(event) => setDraft(row, axis, event.currentTarget.value)}
              onkeydown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void commit(row, axis, false);
                }
              }}
              onblur={() => void commit(row, axis, true)}
            />
          {/each}
          {#if errors[row.attrName]}<span class="transform-error" title={errors[row.attrName]}>!</span>{/if}
        </span>
      </div>
    {/each}
  </div>
{/if}

<style>
  .transform-op-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.1rem 0;
    font-size: 0.8rem;
  }

  .transform-op-name {
    flex: 1;
    color: var(--text-input);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .transform-fields {
    display: inline-flex;
    gap: 0.25rem;
    align-items: center;
  }

  .transform-input {
    width: 4rem;
    padding: 0.1rem 0.25rem;
    border: 1px solid var(--input-border-soft);
    border-radius: 3px;
    background: var(--input-bg-soft);
    color: inherit;
    font: inherit;
    font-size: 0.78rem;
  }

  .transform-input:focus {
    outline: none;
    border-color: var(--focus-border);
  }

  .transform-input.value-error {
    border-color: var(--danger-focus-border);
  }

  .transform-error {
    color: var(--danger-muted);
    font-size: 0.75rem;
  }
</style>
