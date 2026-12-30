use crate::values::ValuePayload;
use serde::{Deserialize, Serialize};

/// One attribute value a batched commit authors: the write
/// `set_attribute_value` takes, listed so the whole commit is one layer
/// transaction (one undo entry) instead of one per write.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttributeWrite {
    pub name: String,
    pub value: ValuePayload,
    /// USD time code (frames), never seconds; None = the default value.
    pub time: Option<f64>,
}

/// One prim's writes in a multi-prim commit: the whole batch is one layer
/// transaction (one undo entry) across every listed prim.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct PrimAttributeWrites {
    pub path: String,
    pub writes: Vec<AttributeWrite>,
    #[serde(default)]
    pub clear_names: Vec<String>,
}

/// Undo/redo availability over IPC (snake_case mirrors in
/// src/lib/stage/types.ts).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoState {
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditTargetInfo {
    pub layer_identifier: String,
    pub is_session: bool,
    pub is_usdz_stage: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayerInfo {
    pub identifier: String,
    pub original_path: Option<String>,
    pub is_session: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayerSaveRequest {
    pub identifier: String,
    pub path: String,
}
