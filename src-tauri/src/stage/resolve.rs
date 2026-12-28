use super::caches::MeshCache;
use super::manifest::PROTO_PREFIX;
use super::tree::stage_err;
use crate::materials::{material_info_with_memos, MaterialInfo};
use crate::mtlx::MtlxMemo;
use crate::skinning::SkelCache;
use crate::tessellation::{pack_geometry, tessellate_prim_with};
use openusd::sdf;
use openusd::usd::Stage;
use openusd_schemas::geom::{PointInstancer, PointInstancerSchema};
use std::collections::HashMap;
use std::sync::Arc;

/// Rewrite a frontend-requested prim path to the prim the request actually
/// reads: `<instancer>/__proto_<i>` resolves to prototype `i`'s real prim
/// path (clamped to the prototypes array with a readable error), every
/// other path passes through untouched. Shared by the GetGeometry and
/// GetMaterial arms so prototype children fetch both through their
/// synthetic paths.
pub(crate) fn resolve_render_path(stage: &Stage, path: &str) -> Result<sdf::Path, String> {
    let parsed =
        sdf::try_into_path(path).map_err(|e| format!("invalid prim path '{}': {}", path, e))?;
    let mut resolved = parsed;
    let mut ancestor = resolved.clone();
    let mut proto_rejection: Option<String> = None;
    loop {
        if let Some((index, parent)) = synthetic_prototype(&ancestor)? {
            match stage.prim(parent.clone()) {
                Ok(parent_prim) if parent_prim.is_valid().map_err(stage_err)? => {
                    let type_name = parent_prim
                        .type_name()
                        .map_err(stage_err)?
                        .map(|token| token.to_string())
                        .unwrap_or_default();
                    if type_name == "PointInstancer" {
                        let prototypes = PointInstancer::from_prim_unchecked(parent_prim)
                            .prototypes_rel()
                            .forwarded_targets()
                            .map_err(stage_err)?;
                        let prototype = prototypes.get(index).cloned().ok_or_else(|| {
                            format!(
                                "prototype index {} out of range: {} has {} prototypes",
                                index,
                                parent,
                                prototypes.len()
                            )
                        })?;
                        let suffix = resolved
                            .as_str()
                            .strip_prefix(ancestor.as_str())
                            .ok_or_else(|| format!("invalid synthetic prototype path: {}", path))?;
                        resolved = sdf::try_into_path(format!("{}{}", prototype, suffix)).map_err(
                            |e| format!("invalid resolved prototype path '{}': {}", path, e),
                        )?;
                        break;
                    }
                    proto_rejection.get_or_insert_with(|| {
                        format!(
                            "invalid prototype path {}: {} is not a PointInstancer",
                            path, parent
                        )
                    });
                }
                Ok(_) => {
                    proto_rejection.get_or_insert_with(|| format!("prim not found: {}", parent));
                }
                Err(e) => {
                    proto_rejection
                        .get_or_insert_with(|| format!("invalid prim path '{}': {}", parent, e));
                }
            }
        }
        let Some(parent) = ancestor.parent() else {
            break;
        };
        ancestor = parent;
    }

    let prim = stage
        .prim(resolved.clone())
        .map_err(|e| format!("invalid prim path '{}': {}", path, e))?;
    if let Some(rejection) = proto_rejection {
        if !prim.is_valid().map_err(stage_err)? {
            return Err(rejection);
        }
    }
    if prim.is_instance_proxy().map_err(stage_err)? {
        if let Some(prototype_prim) = prim.prim_in_prototype().map_err(stage_err)? {
            return Ok(prototype_prim.path().clone());
        }
    }
    Ok(resolved)
}

/// The prototype index and instancer path when `path` is a synthetic
/// `<instancer>/__proto_<i>` child, `Ok(None)` for every other path.
pub(crate) fn synthetic_prototype(path: &sdf::Path) -> Result<Option<(usize, sdf::Path)>, String> {
    let Some(segment) = path.name() else {
        return Ok(None);
    };
    let Some(suffix) = segment.strip_prefix(PROTO_PREFIX) else {
        return Ok(None);
    };
    let Some(index) = suffix.parse::<usize>().ok() else {
        return Ok(None);
    };
    match path.parent() {
        Some(parent) => Ok(Some((index, parent))),
        None => Ok(None),
    }
}

/// Requested-path -> resolved geometry/material key, owner-thread state so
/// identical prototype rebases across copies, batches and playback steps are
/// map lookups instead of recomposed prim walks (0.4 ms measured each); Ok
/// results only — a failed request keeps its readable error every time.
pub(crate) struct ResolveMemo {
    pub(crate) by_path: HashMap<String, sdf::Path>,
    /// The material arms' resolved UDIM tile lists (see materials::UdimMemo).
    pub(crate) udim: crate::materials::UdimMemo,
    /// Document declaration scans for MaterialX source lookups (cleared per
    /// edit epoch with the rest of the memo).
    pub(crate) mtlx: MtlxMemo,
    /// One serialized material per resolved prim/binding path, cleared with
    /// the rest of the memo after every committed mutation.
    pub(crate) materials: HashMap<String, MaterialInfo>,
}

impl ResolveMemo {
    pub(crate) fn new() -> Self {
        Self {
            by_path: HashMap::new(),
            udim: crate::materials::UdimMemo::new(),
            mtlx: MtlxMemo::new(),
            materials: HashMap::new(),
        }
    }

    pub(crate) fn clear(&mut self) {
        self.by_path.clear();
        self.udim.clear();
        self.mtlx.clear();
        self.materials.clear();
    }
}

/// Resolve a frontend-requested prim path for the geometry/material arms,
/// through the edit-epoch memo.
pub(crate) fn resolved_render_path(
    stage: &Stage,
    memo: &mut ResolveMemo,
    path: &str,
) -> Result<sdf::Path, String> {
    match memo.by_path.get(path) {
        Some(resolved) => Ok(resolved.clone()),
        None => {
            let resolved = resolve_render_path(stage, path)?;
            memo.by_path.insert(path.to_owned(), resolved.clone());
            Ok(resolved)
        }
    }
}

/// The material data one prim reads (GetMaterial and GetMaterialBatch):
/// synthetic prototype children resolve their material through the real
/// prototype prim (memoized per edit epoch like the geometry arms, UDIM tiles
/// included).
pub(crate) fn resolved_material_info(
    stage: &Stage,
    memo: &mut ResolveMemo,
    path: &str,
) -> Result<MaterialInfo, String> {
    let resolved = resolved_render_path(stage, memo, path)?;
    let key = resolved.to_string();
    if let Some(info) = memo.materials.get(&key) {
        return Ok(info.clone());
    }
    let info = material_info_with_memos(stage, &key, &mut memo.udim, &mut memo.mtlx)?;
    memo.materials.insert(key, info.clone());
    Ok(info)
}

/// Packed geometry bytes for one prim, tessellating on demand and caching the
/// result (keyed by the resolved path, so prototype children share one
/// tessellation with the prototype prim). Missing prims and non-geometry
/// prims (those outside `renders_geometry`) as well
/// are readable per-call errors; a failed prim never poisons the cache.
pub(crate) fn geometry_bytes(
    stage: &Stage,
    cache: &mut MeshCache,
    memo: &mut ResolveMemo,
    skel: &mut SkelCache,
    path: &str,
    time: Option<f64>,
) -> Result<Arc<[u8]>, String> {
    let prim_path = resolved_render_path(stage, memo, path)?;
    if let Some(packed) = cache.get(prim_path.as_str(), time) {
        return Ok(packed);
    }
    let key = prim_path.to_string();
    let prim = stage
        .prim(prim_path)
        .map_err(|e| format!("invalid prim path '{}': {}", path, e))?;
    if !prim.is_valid().map_err(stage_err)? {
        return Err(format!("prim not found: {}", path));
    }
    match tessellate_prim_with(&prim, time, skel)? {
        Some(mesh) => {
            let packed: Arc<[u8]> = pack_geometry(&mesh).into();
            cache.insert(key, time, packed.clone());
            Ok(packed)
        }
        None => Err(format!("no geometry at {}", path)),
    }
}

#[cfg(test)]
mod material_memo_tests {
    use super::*;
    use crate::stage::open_stage;

    fn fixture(name: &str) -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name)
    }

    #[test]
    fn material_lookup_is_memoized_and_refreshes_after_clear() {
        let (stage, _) = open_stage(&fixture("embedded_mtlx.usda")).expect("stage opens");
        let mut memo = ResolveMemo::new();
        let before = crate::materials::embedded_extractions();

        let first = resolved_material_info(&stage, &mut memo, "/World/Looks/GraphMaterial")
            .expect("material resolves");
        assert_eq!(
            crate::materials::embedded_extractions() - before,
            1,
            "first lookup extracts the embedded MaterialX once"
        );

        let second = resolved_material_info(&stage, &mut memo, "/World/Looks/GraphMaterial")
            .expect("material resolves");
        assert_eq!(second, first);
        assert_eq!(
            crate::materials::embedded_extractions() - before,
            1,
            "repeated lookup is a memo hit, not another extraction"
        );

        memo.clear();
        let third = resolved_material_info(&stage, &mut memo, "/World/Looks/GraphMaterial")
            .expect("material resolves");
        assert_eq!(third, first);
        assert_eq!(
            crate::materials::embedded_extractions() - before,
            2,
            "clear forces a fresh extraction"
        );
    }
}
