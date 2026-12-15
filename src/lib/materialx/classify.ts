// Reports the node types the channel mapper does not represent: the channel
// path maps images onto a native surface, and the notice names the rest.

import type { MtlxMaterial } from "./document";

// Exactly what the channel mapper represents: images onto a native surface.
// shortcut: a channel folded through a constant node (multiply, mix, remap,
// separate, combine, convert, texcoord, place2d) renders unauthored; upgrade
// when constant folding lands (spec §6 puts it in tier 1).
export const CHANNEL_NODES = ["image", "tiledimage", "normalmap"];

export function classifyDocument(material: MtlxMaterial): string[] {
  // The surface is the root of the resolved tree, not a channel node: the
  // channel path always draws it.
  return [...new Set(material.nodeTypes.filter((type) => !isChannelNode(type, material.surfaceType)))].sort();
}

function isChannelNode(type: string, surfaceType: MtlxMaterial["surfaceType"]): boolean {
  return type === surfaceType || CHANNEL_NODES.includes(type);
}
