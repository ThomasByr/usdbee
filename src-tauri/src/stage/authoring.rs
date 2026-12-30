use super::layers::*;
use super::tree::stage_err;
use super::*;
use crate::values::{value_payload_to_sdf, ValuePayload};
use openusd::sdf::{self, ValueTypeName};
use openusd::usd::{
    ApplyMode, Diff, EditTargetArc, ReplayStage, Stage, StageAuthoringError, TimeCode,
};
use openusd::vt;
use openusd_schemas::shade::nodes::{PreviewSurface, UVTexture};
use openusd_schemas::shade::{Connectable, Material, MaterialBindingAPI};
use std::collections::{HashMap, HashSet};

pub(crate) fn is_transform_attribute_name(name: &str) -> bool {
    name == "xformOpOrder" || name.starts_with("xformOp:")
}

/// The guards every mutation shares: the prim must exist, must not be an
/// instance (or live inside one), must be active, and the stage must have
/// its session edit layer. Failures are readable and carry the prim path.
/// `allow_inactive` opens the single sanctioned exception: metadata
/// `active = true` may target an inactive prim (it is the only way back).
/// `allow_instance_root` opens the transform-only exception: xform ops may
/// be authored on an instance root; instance proxies stay refused.
pub(crate) fn editable_prim_with_options(
    stage: &Stage,
    path: &str,
    allow_inactive: bool,
    allow_instance_root: bool,
) -> Result<openusd::usd::Prim, String> {
    let prim_path =
        sdf::try_into_path(path).map_err(|e| format!("invalid prim path '{}': {}", path, e))?;
    let prim = stage
        .prim(prim_path)
        .map_err(|e| format!("invalid prim path '{}': {}", path, e))?;
    if !prim.is_valid().map_err(stage_err)? {
        return Err(format!("prim not found: {}", path));
    }
    if prim.is_instance().map_err(stage_err)? && !allow_instance_root {
        let prototype = prim
            .prototype()
            .map_err(stage_err)?
            .map(|prototype| prototype.to_string())
            .unwrap_or_else(|| "unknown".to_string());
        return Err(format!(
            "edits on instances affect all instances — edit the prototype at {}",
            prototype
        ));
    }
    if prim.is_instance_proxy().map_err(stage_err)? {
        let prototype = prim
            .prim_in_prototype()
            .map_err(stage_err)?
            .map(|prototype| prototype.path().to_string())
            .unwrap_or_else(|| "unknown".to_string());
        return Err(format!(
            "edits inside an instance affect all instances — edit the prototype at {}",
            prototype
        ));
    }
    if !prim.is_active().map_err(stage_err)? && !allow_inactive {
        return Err(format!(
            "prim {} is inactive; reactivate it before editing",
            path
        ));
    }
    if !stage.has_session_layer() {
        return Err(format!("no session layer available for edits on {}", path));
    }
    Ok(prim)
}

fn editable_prim(
    stage: &Stage,
    path: &str,
    allow_inactive: bool,
) -> Result<openusd::usd::Prim, String> {
    editable_prim_with_options(stage, path, allow_inactive, false)
}

/// Whether `target_id` names a layer of the stage's local layer stack — the
/// session layer or any root layer stack layer. Writing on those targets
/// maps scene paths to themselves.
pub(crate) fn is_local_layer_target(stage: &Stage, target_id: &str) -> bool {
    if let Some(session) = stage.edit_target_session() {
        if same_layer(stage, session.layer_identifier(), target_id) {
            return true;
        }
    }
    stage
        .layer_stack()
        .iter()
        .any(|id| same_layer(stage, id, target_id))
}

/// Run `f` with the current edit target mapped for `path`. A local layer
/// stack target maps identity; an external layer target the prim composes
/// from is mapped through the matching arc target, whose guard restores the
/// user's target on drop. A target that neither option sources refuses.
pub(crate) fn with_mapped_edit_target<T>(
    stage: &Stage,
    prim: &openusd::usd::Prim,
    path: &str,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let target_id = stage.edit_target().layer_identifier().to_string();
    if is_local_layer_target(stage, &target_id) {
        return f();
    }
    for arc in [
        EditTargetArc::Reference,
        EditTargetArc::Payload,
        EditTargetArc::Inherit,
        EditTargetArc::Specialize,
    ] {
        let Ok(arc_target) = prim.edit_target_for_arc(arc) else {
            continue;
        };
        if !same_layer(stage, arc_target.layer_identifier(), &target_id) {
            continue;
        }
        let context = stage
            .edit_context(arc_target)
            .map_err(|e| format!("cannot enter edit context for {}: {}", path, e))?;
        let result = f();
        drop(context);
        return result;
    }
    Err(format!(
        "edit target layer {} does not source prim {}; switch edit target to the session layer or a layer that sources this prim",
        target_id, path
    ))
}

/// The ValueTypeName spelling for a payload type: identical to the payload
/// family except the value-type registry calls asset paths "asset".
fn payload_type_name(payload: &ValuePayload) -> Result<ValueTypeName, String> {
    // The serializer's generic spellings map back to the declared USD
    // names create_attribute expects (the gizmo sends the declared
    // spellings directly; these arms keep the round trip consistent). The
    // color-array tags map onto the registered array names: the crate has
    // no color-specific Value kind, and "vec3f[]" is not a registered
    // spelling (the family's usda name is float3[]).
    let spelling = match payload.r#type.as_str() {
        "assetpath" => "asset",
        "vec3f" => "float3",
        "vec3d" => "double3",
        "vec3h" => "half3",
        "token_array" => "token[]",
        "color3f_array" => "color3f[]",
        "float3_array" | "vec3f_array" => "float3[]",
        other => other,
    };
    ValueTypeName::find(spelling)
        .ok_or_else(|| format!("cannot create an attribute of type {}", payload.r#type))
}

/// Author an attribute value on the current edit target (the session layer
/// — see `open_stage`). `time` is a USD time code (frames); `None` authors
/// the default. An attribute nothing declares is created via
/// `Stage::create_attribute` with the payload's type.
pub(crate) fn author_attribute_value(
    stage: &Stage,
    path: &str,
    name: &str,
    payload: &ValuePayload,
    time: Option<f64>,
) -> Result<(), String> {
    let allow_root = is_transform_attribute_name(name);
    let prim = editable_prim_with_options(stage, path, false, allow_root)?;
    let value = value_payload_to_sdf(payload)?;
    let time = time.map(TimeCode::new);
    with_mapped_edit_target(stage, &prim, path, || {
        let authored = prim
            .attributes()
            .map_err(stage_err)?
            .into_iter()
            .find(|attribute| attribute.name() == name);
        match authored {
            // set_at stamps the edit-target spec from the composed declaration
            // when the attribute is declared but unauthored.
            Some(attribute) => {
                attribute
                    .set_at(value, time)
                    .map_err(|e| format!("failed to set {} on {}: {}", name, path, e))?;
            }
            None => {
                let attribute_path = prim
                    .path()
                    .append_property(name)
                    .map_err(|e| format!("invalid attribute path {}.{}: {}", path, name, e))?;
                // One builder edit: the spec AND its value commit as a single
                // transaction, so one undo reverts the whole creation — a
                // separate create_attribute call would make the creation two
                // undo steps.
                stage
                    .attribute_builder(attribute_path, payload_type_name(payload)?)
                    .set_at(value, time)
                    .build()
                    .map_err(|e| format!("failed to create {} on {}: {}", name, path, e))?;
            }
        }
        Ok(())
    })
}

struct GroupedWrite {
    name: String,
    property_path: sdf::Path,
    type_name: ValueTypeName,
    values: Vec<(vt::Value, Option<TimeCode>)>,
}

struct PreparedPrimWritePlan {
    path: String,
    prim: openusd::usd::Prim,
    clears: Vec<(String, sdf::Path, ValueTypeName)>,
    groups: Vec<GroupedWrite>,
}

/// Validate and pre-convert one prim's write batch before any `stage.edit`:
/// every refusal here authors nothing on the stage.
fn prepare_prim_write_plan(
    stage: &Stage,
    path: &str,
    writes: &[AttributeWrite],
    clear_names: &[String],
) -> Result<PreparedPrimWritePlan, String> {
    // An empty batch would still record a journal entry and emit a change,
    // leaving an undo step that can revert nothing: refuse it instead.
    if writes.is_empty() && clear_names.is_empty() {
        return Err(format!("no attribute writes or clears given for {}", path));
    }
    let mut seen_clears = HashSet::with_capacity(clear_names.len());
    for name in clear_names {
        if name.is_empty() {
            return Err(format!("empty attribute name in clear batch for {}", path));
        }
        if !seen_clears.insert(name.as_str()) {
            return Err(format!(
                "duplicate attribute {} in clear batch for {}",
                name, path
            ));
        }
        if writes.iter().any(|write| write.name.as_str() == name) {
            return Err(format!(
                "attribute {}.{} cannot be both set and cleared in one batch",
                path, name
            ));
        }
    }
    let allow_root = writes
        .iter()
        .all(|write| is_transform_attribute_name(&write.name))
        && clear_names
            .iter()
            .all(|name| is_transform_attribute_name(name));
    let prim = editable_prim_with_options(stage, path, false, allow_root)?;
    let prim_attributes = prim.attributes().map_err(stage_err)?;
    let fallback_clear_type = ValueTypeName::find("double3")
        .ok_or_else(|| format!("double3 value type unavailable for clear on {}", path))?;
    let mut clears = Vec::with_capacity(clear_names.len());
    for name in clear_names {
        let property_path = prim
            .path()
            .append_property(name)
            .map_err(|e| format!("invalid attribute path {}.{}: {}", path, name, e))?;
        // `plan_property_spec` takes the composed declaration first, so the
        // fallback only matters for an attribute nothing declares.
        let type_name = prim_attributes
            .iter()
            .find(|attribute| attribute.name() == name.as_str())
            .and_then(|attribute| attribute.type_name().ok().flatten())
            .unwrap_or_else(|| fallback_clear_type.clone());
        clears.push((name.clone(), property_path, type_name));
    }
    let mut groups: Vec<GroupedWrite> = Vec::new();
    for write in writes {
        let value = value_payload_to_sdf(&write.value)?;
        // The type is the creation fallback only: `plan_property_spec` takes
        // the composed declaration first (target spec, schema, strongest
        // opinion), so an existing attribute keeps the type it has.
        let type_name = payload_type_name(&write.value)?;
        let time = write.time.map(TimeCode::new);
        match groups.iter_mut().find(|group| group.name == write.name) {
            Some(group) => group.values.push((value, time)),
            None => {
                let property_path = prim.path().append_property(&write.name).map_err(|e| {
                    format!("invalid attribute path {}.{}: {}", path, write.name, e)
                })?;
                groups.push(GroupedWrite {
                    name: write.name.clone(),
                    property_path,
                    type_name,
                    values: vec![(value, time)],
                });
            }
        }
    }
    Ok(PreparedPrimWritePlan {
        path: path.to_string(),
        prim,
        clears,
        groups,
    })
}

/// Apply all prepared plans in ONE `Stage::edit` transaction. All or nothing:
/// the crate drops the queued edits when the closure fails, so a refused batch
/// authors nothing.
fn apply_prepared_plans(stage: &Stage, plans: Vec<PreparedPrimWritePlan>) -> Result<(), String> {
    let fallback_path = plans
        .first()
        .map(|plan| plan.path.clone())
        .unwrap_or_default();
    // The prim path and attribute whose `build` failed, so the refusal names
    // them. Cleared once every builder planned: a failure after the loop is
    // the commit's own and names no single attribute.
    let mut failed: Option<(String, String)> = None;
    stage
        .edit(|edit| -> Result<(), StageAuthoringError> {
            for plan in plans {
                let plan_path = plan.path;
                for (name, property_path, type_name) in plan.clears {
                    failed = Some((plan_path.clone(), name));
                    edit.attribute_builder(property_path, type_name)
                        .clear()
                        .build()?;
                }
                for GroupedWrite {
                    name,
                    property_path,
                    type_name,
                    values,
                } in plan.groups
                {
                    failed = Some((plan_path.clone(), name));
                    let mut builder = edit.attribute_builder(property_path, type_name);
                    for (value, time) in values {
                        builder = builder.set_at(value, time);
                    }
                    builder.build()?;
                }
            }
            failed = None;
            Ok(())
        })
        .map_err(|e| match failed {
            Some((path, name)) => format!("failed to set {} on {}: {}", name, path, e),
            None => format!("failed to author {}: {}", fallback_path, e),
        })
}

/// Author a batch of attribute writes and clears on one prim as ONE layer
/// transaction, so the crate seals one undo entry for the whole commit. The
/// authoring rules are `author_attribute_value`'s (set a composed value,
/// create what nothing declares), queued into one `Stage::edit`; repeated
/// writes to one attribute collapse onto one builder so several times coexist.
pub(crate) fn author_attribute_values(
    stage: &Stage,
    path: &str,
    writes: &[AttributeWrite],
    clear_names: &[String],
) -> Result<(), String> {
    let plan = prepare_prim_write_plan(stage, path, writes, clear_names)?;
    let prim = plan.prim.clone();
    with_mapped_edit_target(stage, &prim, path, || {
        apply_prepared_plans(stage, vec![plan])
    })
}

/// Author several prims' writes and clears as ONE layer transaction: every
/// item is prepared before any edit so a bad item refuses the whole batch,
/// and every write lands on a local edit target in one `Stage::edit` closure
/// (one undo entry for all prims).
pub(crate) fn author_attribute_values_batch(
    stage: &Stage,
    items: &[PrimAttributeWrites],
) -> Result<(), String> {
    if items.is_empty() {
        return Err("no prims in attribute batch".to_string());
    }
    let mut plans = Vec::with_capacity(items.len());
    for item in items {
        plans.push(prepare_prim_write_plan(
            stage,
            &item.path,
            &item.writes,
            &item.clear_names,
        )?);
    }
    let target_id = stage.edit_target().layer_identifier().to_string();
    if !is_local_layer_target(stage, &target_id) {
        return Err(
            "multi-prim batch requires a local edit target (session or layer stack); switch edit target to session layer"
                .to_string(),
        );
    }
    apply_prepared_plans(stage, plans)
}

/// Author a prim metadata field on the current edit target. Only the keys
/// the inspector can edit land (active, kind, customData); anything else is
/// a readable refusal. `Prim::set_metadata` takes `&'static str` keys, so
/// the dispatch is a fixed match, not a passthrough of the request key.
pub(crate) fn author_prim_metadata(
    stage: &Stage,
    path: &str,
    key: &str,
    payload: &ValuePayload,
) -> Result<(), String> {
    // The reactivation exception: `active` with value true is the one
    // mutation an inactive prim accepts (it is the only way back).
    let reactivating = key == "active" && payload.data == serde_json::Value::Bool(true);
    let prim = editable_prim(stage, path, reactivating)?;
    let value = value_payload_to_sdf(payload)?;
    match key {
        "active" => {
            let active = match value {
                vt::Value::Bool(active) => active,
                _ => return Err(format!("active metadata needs a bool value on {}", path)),
            };
            prim.set_active(active)
                .map_err(|e| format!("failed to set active on {}: {}", path, e))?;
        }
        "kind" => {
            let kind = match value {
                vt::Value::Token(token) => token.as_str().to_owned(),
                vt::Value::String(text) => text,
                _ => return Err(format!("kind metadata needs a token value on {}", path)),
            };
            prim.set_kind(kind)
                .map_err(|e| format!("failed to set kind on {}: {}", path, e))?;
        }
        "customData" => {
            prim.set_metadata("customData", value)
                .map_err(|e| format!("failed to set customData on {}: {}", path, e))?;
        }
        other => {
            return Err(format!("metadata key not editable yet: {}", other));
        }
    }
    Ok(())
}

/// The `usd-stage-changed` path a successful edit announces. A prim inside
/// a native-instance prototype subtree renders under every rebased instance
/// path, so the frontend's targeted in-place refresh at the prototype path
/// would find nothing to update and the instances would stay visually
/// stale — the conservative "/" (full scene rebuild) is the only correct
/// announcement. openusd currently refuses authoring into the prototype
/// namespace outright (C++ `_ValidateEditPrim`), so this guard is the
/// emission's contract if that refusal ever lifts.
pub(crate) fn edit_emission_path(stage: &Stage, path: &str) -> String {
    // A detection failure must never risk a missed refresh: any error
    // reading prototype membership announces the conservative "/".
    let in_prototype = sdf::try_into_path(path)
        .map(|prim_path| {
            stage
                .prim(prim_path)
                .ok()
                .and_then(|prim| prim.is_in_prototype().ok())
                .unwrap_or(true)
        })
        .unwrap_or(true);
    if in_prototype {
        "/".to_string()
    } else {
        path.to_string()
    }
}

/// Author (or clear, with `None`) one variant-set selection on the current
/// edit target. The crate has `VariantSet::set_selection` and
/// `clear_selection` (usd/prim.rs 1774, 1785 in 0.9.0), but this path keeps
/// its own write: it preserves a hand-authored layer's dictionary spelling of
/// the field and clears the field when the dict empties, which the crate's
/// calls do not. It writes the `variantSelection` field the way C++
/// `UsdPrimData::SetVariantSelection` does: read the target layer's own
/// opinion, set or remove the set's entry, erase the field when the dict
/// empties.
///
/// A target on a layer the prim composes FROM (a referenced asset) needs
/// the arc's namespace mapping: the identity mapping a plain layer target
/// carries would author at the composed path, which composes nowhere in
/// the source layer. The matching arc target (`edit_target_for_arc`) is
/// located by layer and installed for the write via `edit_context`, which
/// restores the user's target on drop.
pub(crate) fn author_variant_selection(
    stage: &Stage,
    path: &str,
    variant_set: &str,
    selection: Option<&str>,
) -> Result<(), String> {
    let prim = editable_prim(stage, path, false)?;
    let target_id = stage.edit_target().layer_identifier().to_string();
    for arc in [
        EditTargetArc::Reference,
        EditTargetArc::Payload,
        EditTargetArc::Inherit,
        EditTargetArc::Specialize,
    ] {
        let Ok(arc_target) = prim.edit_target_for_arc(arc) else {
            continue;
        };
        if !same_layer(stage, arc_target.layer_identifier(), &target_id) {
            continue;
        }
        // The current target IS this arc's source layer: write through the
        // arc mapping so the selection lands at the layer-side spec path.
        let context = stage
            .edit_context(arc_target)
            .map_err(|e| variant_selection_err(path, variant_set, &e))?;
        apply_variant_selection(&prim, path, variant_set, selection)?;
        drop(context);
        return Ok(());
    }
    // No arc sources the prim from the target layer: a local stack target
    // (session/root/sublayer), whose identity mapping is already correct.
    apply_variant_selection(&prim, path, variant_set, selection)
}

/// The read-modify-write of the `variantSelection` field against whatever
/// edit target is current.
fn apply_variant_selection(
    prim: &openusd::usd::Prim,
    path: &str,
    variant_set: &str,
    selection: Option<&str>,
) -> Result<(), String> {
    prim.clone()
        .update_metadata("variantSelection", |local| {
            let mut selections = match local {
                Some(vt::Value::VariantSelectionMap(map)) => map,
                // Hand-authored layers may spell the field as a plain
                // dictionary; keep those sibling selections.
                Some(vt::Value::Dictionary(dict)) => dict
                    .into_iter()
                    .filter_map(|(set, value)| match value {
                        vt::Value::Token(token) => Some((set, token.as_str().to_owned())),
                        vt::Value::String(value) => Some((set, value)),
                        _ => None,
                    })
                    .collect(),
                _ => HashMap::new(),
            };
            match selection {
                Some(selection) => {
                    selections.insert(variant_set.to_owned(), selection.to_owned());
                    Some(vt::Value::VariantSelectionMap(selections))
                }
                None => {
                    selections.remove(variant_set);
                    // An emptied dict clears the field entirely, the way a
                    // selection delete reads back as "nothing authored here".
                    if selections.is_empty() {
                        None
                    } else {
                        Some(vt::Value::VariantSelectionMap(selections))
                    }
                }
            }
        })
        .map(|_| ())
        .map_err(|e| variant_selection_err(path, variant_set, &e))
}

fn variant_selection_err(path: &str, variant_set: &str, error: impl std::fmt::Display) -> String {
    format!(
        "failed to set variant selection {} on {}: {}",
        variant_set, path, error
    )
}

/// Author (or clear, with `None`) the texture material for the prim at
/// `path`. `Some(texture)` builds, under a `/Looks` scope, the per-prim
/// network — a Material at a stable full-prim-path-derived `/Looks` path
/// holding a UsdPreviewSurface shader and a UsdUVTexture shader, `inputs:file` ← the texture (authored
/// verbatim; resolution is read-time), `outputs:rgb` →
/// `inputs:diffuseColor`, `outputs:surface` → the Material's terminal — and
/// binds it via MaterialBindingAPI. `None` clears the prim's
/// `material:binding` targets.
pub(crate) fn author_prim_texture(
    stage: &Stage,
    path: &str,
    texture: Option<&str>,
) -> Result<bool, String> {
    let prim = editable_prim(stage, path, false)?;
    match texture {
        Some(texture) => bind_prim_texture(stage, &prim, path, texture).map(|_| true),
        None => clear_prim_texture(&prim, path),
    }
}

/// The material prim path a texture bind authors for `path`.
pub(crate) fn texture_material_path(path: &str) -> String {
    let mut name = path
        .trim_matches('/')
        .split('/')
        .map(|segment| {
            let mut encoded = String::new();
            for byte in segment.bytes() {
                if byte.is_ascii_alphanumeric() {
                    encoded.push(char::from(byte));
                } else {
                    // Underscores are escaped too, and hex escapes are
                    // `_XX` with hex digits, so a segment never contains
                    // `__`: joining segments with `__` cannot collide.
                    encoded.push_str(&format!("_{:02X}", byte));
                }
            }
            encoded
        })
        .collect::<Vec<_>>()
        .join("__");
    if name.starts_with(|c: char| c.is_ascii_digit()) {
        name.insert(0, '_');
    }
    format!("/Looks/{}_Mat", name)
}

/// One undo step for the whole network: the crate seals one undo entry per
/// committed layer transaction, and the shade API needs several specs
/// (material, shaders, connections), so the network is authored on a
/// throwaway stage with the crate's shade API, its forward diffs merge into
/// one Diff, and a single `apply_diff` replays it onto the current edit
/// target — the same commit seam the redo arm uses.
fn bind_prim_texture(
    stage: &Stage,
    prim: &openusd::usd::Prim,
    path: &str,
    texture: &str,
) -> Result<(), String> {
    let scratch = ReplayStage::from(
        Stage::builder()
            .schema_registry(openusd_schemas::schema_registry())
            .in_memory("texture-material-scratch.usda")
            .map_err(|e| texture_err(path, e))?,
    );
    let material_path = texture_material_path(path);
    let author = || -> Result<(), openusd_schemas::SchemaError> {
        scratch.define_typed_prim("/Looks", "Scope")?;
        let material = Material::define(&scratch, material_path.clone())?;
        let surface =
            PreviewSurface::define(&scratch, format!("{}/PreviewSurface", material_path))?;
        let albedo = UVTexture::define(&scratch, format!("{}/Albedo", material_path))?;
        albedo
            .shader()
            .create_input("file", "asset")?
            .set(vt::Value::AssetPath(sdf::AssetPath::new(texture)))?;
        let rgb = albedo.shader().create_output("rgb", "float3")?;
        surface
            .shader()
            .create_input("diffuseColor", "color3f")?
            .connect_to(&rgb)?;
        let surface_output = surface.shader().create_output("surface", "token")?;
        material
            .create_surface_output()?
            .connect_to(&surface_output)?;
        // The bound prim must compose on the scratch stage for the binding
        // authoring; its spec op is dropped from the diff below so the
        // replay never touches the target prim's own prim spec.
        let proxy = scratch.override_prim(prim.path().clone())?;
        MaterialBindingAPI::from_prim_unchecked(proxy).bind(material_path)?;
        Ok(())
    };
    author().map_err(|e| texture_err(path, e))?;
    let mut edits = Vec::new();
    for diff in scratch.diff() {
        edits.extend(diff.edits);
    }
    edits.retain(|edit| edit.path() != prim.path());
    if edits.is_empty() {
        return Err(texture_err(path, "the material network authored nothing"));
    }
    stage
        .apply_diff(
            &Diff {
                edits,
                mapping: None,
            },
            ApplyMode::CurrentEditTarget,
        )
        .map_err(|e| texture_err(path, e))
}

/// Clears the prim's `material:binding` targets and leaves the network under
/// `/Looks` in place. Removing it is possible in openusd 0.9
/// (`Stage::remove_prim`, or a `NamespaceEditor` batch), but a clear must not:
/// another prim can bind the same material, and a namespace batch cannot join
/// the network's single `apply_diff` transaction, so undo would need several
/// presses to put back one click. Rel targets list-compose, so a binding
/// authored on a layer weaker than the current edit target can survive the
/// clear; v1 clears what set_prim_texture itself authored.
fn clear_prim_texture(prim: &openusd::usd::Prim, path: &str) -> Result<bool, String> {
    let bound = MaterialBindingAPI::from_prim_unchecked(prim.clone())
        .direct_binding("")
        .map_err(|e| texture_err(path, e))?;
    if bound.is_none() {
        // Nothing is bound through this prim's own relationship; authoring
        // an empty target list would only create spec noise.
        return Ok(false);
    }
    prim.author_relationship_targets("material:binding", None::<sdf::Path>)
        .map(|_| true)
        .map_err(|e| texture_err(path, e))
}

fn texture_err(path: &str, error: impl std::fmt::Display) -> String {
    format!(
        "failed to author the texture material on {}: {}",
        path, error
    )
}

#[cfg(test)]
mod texture_material_path_tests {
    use super::texture_material_path;

    // Adversarial prim paths from the audit: encoding each segment must keep
    // distinct paths on distinct Material names, including digit-leading ones.
    #[test]
    fn material_names_cannot_collide() {
        let pairs = [
            ("/A_", "/A/5F"),
            ("/A", "/A_/5F"),
            ("/A_/5F", "/A/5F_"),
            ("/1A", "/1A_"),
            ("/1A", "/1A/2"),
        ];
        for (left, right) in pairs {
            let left_name = texture_material_path(left);
            let right_name = texture_material_path(right);
            assert_ne!(left_name, right_name, "{left} and {right} collided");
        }

        assert_eq!(texture_material_path("/1A"), "/Looks/_1A_Mat");
        let names: Vec<String> = [
            "/A_", "/A/5F", "/A", "/A_/5F", "/A/5F_", "/1A", "/1A_", "/1A/2",
        ]
        .iter()
        .map(|path| texture_material_path(path))
        .collect();
        let mut unique = names.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), names.len(), "names: {names:?}");
    }
}

#[cfg(test)]
mod edit_emission_tests {
    use super::*;
    use crate::stage::open_stage;

    fn fixture(name: &str) -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name)
    }

    // A write landing inside a native-instance prototype subtree must
    // announce "/" (full scene rebuild): the instances render under
    // rebased paths, so a targeted in-place refresh at the prototype
    // path would find nothing to update and they would stay stale.
    #[test]
    fn prototype_subtree_edits_announce_the_root_path() {
        let (stage, _) = open_stage(&fixture("instanced.usda")).expect("stage should open");
        assert_eq!(edit_emission_path(&stage, "/__Prototype_1"), "/");
        assert_eq!(edit_emission_path(&stage, "/__Prototype_1/Wheel"), "/");
        // Everything outside the prototype namespace keeps its own path:
        // instance prims and proxies (whose writes other guards refuse)
        // and plain prims alike.
        assert_eq!(edit_emission_path(&stage, "/Scene"), "/Scene");
        assert_eq!(
            edit_emission_path(&stage, "/Scene/WheelA/Wheel"),
            "/Scene/WheelA/Wheel"
        );
    }
}
