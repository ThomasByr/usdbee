import { keyOf } from "#lib/stage/variantFilter.js";
import type { VariantSetInfo } from "#lib/stage/types.js";

export interface VariantActionPort {
  setVariantSelectionAt(path: string, setName: string, selection: string | null): Promise<string | null>;
  resetVariantPrim(path: string): Promise<string | null>;
  resetAllVariants(): Promise<string | null>;
}

export function createVariantState(port: VariantActionPort) {
  let pending = $state<Record<string, boolean>>({});
  let errors = $state<Record<string, string | null>>({});
  let resetting = $state(false);
  let resetError = $state<string | null>(null);

  async function choose(path: string, set: VariantSetInfo, selection: string | null) {
    const key = keyOf(path, set.name);
    if (pending[key]) return;
    pending[key] = true;
    errors[key] = null;
    try {
      errors[key] = await port.setVariantSelectionAt(path, set.name, selection);
    } finally {
      pending[key] = false;
    }
  }

  async function resetPrim(path: string) {
    if (resetting) return;
    resetting = true;
    resetError = null;
    try {
      resetError = await port.resetVariantPrim(path);
    } finally {
      resetting = false;
    }
  }

  async function resetAll() {
    if (resetting) return;
    resetting = true;
    resetError = null;
    try {
      resetError = await port.resetAllVariants();
    } finally {
      resetting = false;
    }
  }

  return {
    get pending() {
      return pending;
    },
    get errors() {
      return errors;
    },
    get resetting() {
      return resetting;
    },
    get resetError() {
      return resetError;
    },
    choose,
    resetPrim,
    resetAll,
  };
}
