// Decides how a parsed material is drawn. The channel path maps images onto a
// native surface; anything it cannot express needs a generated shader.

import type { MtlxMaterial } from "./document";

export type MaterialFidelity = "auto" | "channels" | "generated";

// Exactly what the channel mapper represents: images onto a native surface.
// shortcut: a channel folded through a constant node (multiply, mix, remap,
// separate, combine, convert, texcoord, place2d) renders unauthored and makes
// the document generate a shader under "auto"; upgrade when folding single
// chains lands with the fidelity work (spec §6 puts constant folds in tier 1).
export const CHANNEL_NODES = ["image", "tiledimage", "normalmap"];

export interface Classification {
  useGenerated: boolean;
  ignored: string[];
}

export function classifyDocument(material: MtlxMaterial, fidelity: MaterialFidelity): Classification {
  if (fidelity === "generated") return { useGenerated: true, ignored: [] };
  // The surface is the root of the resolved tree, not a channel node: the
  // channel path always draws it.
  const ignored = [
    ...new Set(material.nodeTypes.filter((type) => !isChannelNode(type, material.surfaceType))),
  ].sort();
  return {
    useGenerated: fidelity === "auto" && ignored.length > 0,
    ignored,
  };
}

function isChannelNode(type: string, surfaceType: MtlxMaterial["surfaceType"]): boolean {
  return type === surfaceType || CHANNEL_NODES.includes(type);
}
