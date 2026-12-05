//! UsdSkel skinning (skinning feature, Task 2): evaluate the skeletal
//! binding of one skinned prim at `time` and rewrite its points (and
//! vertex-scoped authored normals) in place, in the prim's own local
//! space — the same space `tessellation::mesh_data` reads points in.
//!
//! The math is entirely the openusd-schemas `skel` toolkit: binding
//! resolution (`BindingAPI`), the skeleton's static data (`SkeletonQuery`),
//! the per-prim influence set (`SkinningQuery`) and the linear-blend-skinning
//! helpers. The one piece this module owns is the space mapping: the crate's
//! `skinned_points` returns points in SKEL space (the SkelRoot's frame), so
//! the results must be mapped back into the mesh's local space through the
//! mesh's local-to-SkelRoot chain `L` (points through `L⁻¹`, normals through
//! the inverse-transpose of `L⁻¹`, renormalized).
//!
//! The backend never panics on user data, so every crate call here is
//! preceded by a validation guard and every failure surfaces as a readable
//! `Err` (the tessellation caller then logs and renders the prim unskinned).

use std::collections::HashMap;

use openusd::gf::{Mat4d, Vec3f};
use openusd::usd::{Prim, PrimPredicate, SchemaBase, TimeCode};
use openusd::vt;
use openusd_schemas::skel::{
    skinning, AnimQuery, Animation, BindingAPI, Cache, Pose, Root, Skeleton, SkeletonQuery,
};

use crate::values;

fn err(context: &str, error: impl std::fmt::Display) -> String {
    format!("skinning {context}: {error}")
}

/// The skeleton bound into `prim`'s skinning binding: the nearest of the
/// prim and its ancestors that authors `skel:skeleton`
/// (pxr `GetInheritedSkeleton`). `None` when nothing in the chain binds a
/// valid `Skeleton`.
fn inherited_skeleton(prim: &Prim) -> Result<Option<Skeleton>, String> {
    let path = prim.path().to_string();
    BindingAPI::from_prim_unchecked(prim.clone())
        .inherited_skeleton()
        .map_err(|e| err(&path, e))
}

/// The animation source that poses `skeleton`'s joints, with pxr
/// precedence: a source on the SKELETON's chain wins over one on the
/// mesh's own chain (OpenUSD#3532). `None` when neither chain binds one
/// (rest-pose fallback).
fn bound_animation_source(prim: &Prim, skeleton: &Skeleton) -> Result<Option<Animation>, String> {
    let path = prim.path().to_string();
    let on_skeleton = BindingAPI::from_prim_unchecked(skeleton.prim().clone())
        .inherited_animation_source()
        .map_err(|e| err(&path, e))?;
    if on_skeleton.is_some() {
        return Ok(on_skeleton);
    }
    BindingAPI::from_prim_unchecked(prim.clone())
        .inherited_animation_source()
        .map_err(|e| err(&path, e))
}

/// Per-walk cache for the manifest's skel motion scan: the
/// time-varying answer for one (skeleton, animation source) pair, shared
/// by every mesh bound to the same pair during one skeleton build.
pub(crate) type SkelAnimMemo = HashMap<(String, Option<String>), bool>;

/// Whether `prim`'s UsdSkel binding drives its points over time: the
/// bound animation's joint transforms might be time-varying. Resolution
/// reuses the skinning path's helpers (including the pxr precedence
/// above); `Ok(false)` for prims without a skeleton, without an
/// animation source, or with a broken binding — the manifest only flags
/// prims whose geometry playback must refetch, and tessellation reports
/// full binding errors.
///
/// shortcut: blend-shape-only animations don't set geometry_animated, when
/// blend shapes move into the supported scope.
pub(crate) fn skel_joint_transforms_vary(
    prim: &Prim,
    memo: &mut SkelAnimMemo,
) -> Result<bool, String> {
    let path = prim.path().to_string();
    let Some(skeleton) = inherited_skeleton(prim)? else {
        return Ok(false);
    };
    let anim_source = bound_animation_source(prim, &skeleton)?;
    let key = (
        skeleton.path().to_string(),
        anim_source
            .as_ref()
            .map(|animation| animation.path().to_string()),
    );
    if let Some(varying) = memo.get(&key) {
        return Ok(*varying);
    }
    let varying = match anim_source {
        None => false,
        Some(animation) => {
            let query = AnimQuery::new(animation).map_err(|e| err(&path, e))?;
            // 0.8 answered no query for an animation with neither joints nor
            // blend shapes; 0.9 answers one with empty orders.
            if query.joint_order().is_empty() && query.blend_shape_order().is_empty() {
                return Ok(false);
            }
            query
                .joint_transforms_might_be_time_varying()
                .map_err(|e| err(&path, e))?
        }
    };
    memo.insert(key, varying);
    Ok(varying)
}

/// Skin `points` (and, when passed, per-vertex `normals`) of `prim` at
/// `time` through its UsdSkel binding, in place. `Ok(false)` when the prim
/// carries no `SkelBindingAPI` (the common case; the caller skips);
/// `Ok(true)` when the arrays were rewritten; `Err` for a
/// detected-but-broken binding — in which case the inputs are left
/// untouched and the caller renders them unskinned.
///
/// `time` is `None` for the default time: the authored default values, as
/// `UsdTimeCode::Default` reads them (time samples are ignored). Rigidly
/// deformed (constant-interpolation) prims skin through their single 4×4.
///
/// shortcut: blend shapes are not evaluated (skinning only), when real rig
/// assets need them.
pub fn skin_mesh(
    prim: &Prim,
    time: Option<f64>,
    points: &mut Vec<Vec3f>,
    normals: Option<&mut Vec<Vec3f>>,
) -> Result<bool, String> {
    let path = prim.path().to_string();
    let time_code = time.map(TimeCode::new);
    let stage = prim.stage();
    let Some(binding) = BindingAPI::get(stage, prim.path().clone()).map_err(|e| err(&path, e))?
    else {
        return Ok(false);
    };

    let Some(skeleton) = inherited_skeleton(prim)? else {
        return Err(format!("skel binding without skeleton: {path}"));
    };
    let skeleton_path = skeleton.path();
    let Some(skeleton_resolver) = SkeletonQuery::new(&skeleton).map_err(|e| err(&path, e))? else {
        return Err(format!(
            "skel skeleton {skeleton_path} has no bindTransforms matching its joints"
        ));
    };
    let joint_count = skeleton_resolver.joint_order().len();
    // The crate's compute_skinning_transforms panics on a length mismatch
    // between joints and bind transforms; an unauthored or mismatched
    // bindTransforms array is broken user data, not a panic. The crate folds
    // that mismatch into a missing bind pose.
    let Some(inverse_bind) = skeleton_resolver.inverse_bind_transforms() else {
        return Err(format!(
            "skel skeleton {skeleton_path} has no bindTransforms matching its joints"
        ));
    };

    // Joint-local transforms at `time`, in the skeleton's joint order:
    // the bound animation's, remapped by name (pxr RemapTransforms gives
    // unmapped joints identity); or the skeleton's restTransforms when no
    // animation source is bound (the spec's fallback pose).
    let anim_source = bound_animation_source(prim, &skeleton)?;
    let local_xforms = match anim_source {
        Some(animation) => {
            let anim_path = animation.path().to_string();
            let query = AnimQuery::new(animation).map_err(|e| err(&path, e))?;
            // 0.8 answered no query for an animation with neither joints nor
            // blend shapes; 0.9 answers one with empty orders.
            if query.joint_order().is_empty() && query.blend_shape_order().is_empty() {
                return Err(format!("skel animation source has no joints: {anim_path}"));
            }
            // A `None` time is the default time, as the schema reads it.
            let Some(anim_locals) = query
                .joint_local_transforms(time_code)
                .map_err(|e| err(&path, e))?
            else {
                return Err(format!(
                    "skel animation source cannot compute joint transforms: {anim_path}"
                ));
            };
            let mut locals = vec![Mat4d::IDENTITY; joint_count];
            for (anim_index, target) in skeleton
                .map_anim_joints(query.joint_order())
                .map_err(|e| err(&path, e))?
                .iter()
                .enumerate()
            {
                if let Some(skeleton_index) = target {
                    locals[*skeleton_index] = anim_locals[anim_index];
                }
            }
            locals
        }
        None => {
            let Some(rest) = skeleton_resolver.rest_local_transforms() else {
                return Err(format!(
                    "skel skeleton {skeleton_path} has no restTransforms matching its joints (and no animation source)"
                ));
            };
            rest.to_vec()
        }
    };

    let skel_xforms =
        skinning::joint_local_to_skel_space(&local_xforms, skeleton_resolver.topology(), None)
            .and_then(|skel| skinning::skinning_transforms(&skel, inverse_bind));
    let Some(skinning_xforms) = skel_xforms else {
        return Err(format!(
            "skel skinning transforms do not match the joint count on {path}"
        ));
    };

    // The crate builds skinning queries through its cache, over the SkelRoot the
    // binding lives under: that walk is what resolves the skeleton the query's
    // joint order comes from.
    // shortcut: the cache is rebuilt per call, so a rig that skins N meshes
    // walks its SkelRoot N times per time code; hold one cache per SkelRoot
    // beside the stage's other caches when a large animated rig shows it.
    let mut current = prim.clone();
    let root = loop {
        if let Some(root) = Root::from_prim(current.clone()).map_err(|e| err(&path, e))? {
            break root;
        }
        let Some(parent) = current.parent() else {
            return Err(format!("skel binding without SkelRoot ancestor: {path}"));
        };
        current = parent;
    };
    let mut cache = Cache::new();
    cache
        .populate(&root, PrimPredicate::DEFAULT_PROXIES)
        .map_err(|e| err(&path, e))?;
    let Some(skinning_resolver) = cache.skinning_query(prim) else {
        return Err(format!("skel binding without joint influences: {path}"));
    };

    if !skinning_resolver.has_joint_influences() {
        return Err(format!("skel binding without joint influences: {path}"));
    }
    // A rigidly deformed prim shares one influence run across every point,
    // and skins through a single 4×4 instead of per-point blending.
    let rigid = skinning_resolver.is_rigidly_deformed();

    // Every guard below keeps user data away from a crate call that would
    // answer an error: a broken binding surfaces as a readable message here.
    let indices = binding
        .joint_indices()
        .map_err(|e| err(&path, e))?
        .unwrap_or_default();
    let influences = skinning_resolver.influences_per_component();
    let weights: Vec<f32> = match binding
        .joint_weights_attr()
        .get::<vt::Value>()
        .map_err(|e| err(&path, e))?
    {
        // The resolver widens double-authored weights, so decode the raw
        // value either way (mirrors the crate's own decode).
        Some(vt::Value::FloatVec(values)) => values,
        Some(vt::Value::DoubleVec(values)) => {
            values.into_iter().map(|weight| weight as f32).collect()
        }
        _ => Vec::new(),
    };
    if indices.len() != weights.len() {
        return Err(format!(
            "skel jointIndices/jointWeights length mismatch on {path}: {} != {}",
            indices.len(),
            weights.len()
        ));
    }
    let expected_indices = match rigid {
        true => influences,
        false => points.len() * influences,
    };
    if indices.len() != expected_indices {
        return Err(format!(
            "skel jointIndices length {} on {path} does not match {expected_indices} for {} points",
            indices.len(),
            points.len()
        ));
    }
    // The joint order the influences count against: the prim's authorial
    // `skel:joints` where it has one, the skeleton's else.
    let joint_order_len = skinning_resolver
        .joint_order()
        .map_or(joint_count, |order| order.len());
    if indices
        .iter()
        .any(|&index| index < 0 || index as usize >= joint_order_len)
    {
        return Err(format!("skel jointIndices out of range on {path}"));
    }
    // Malformed weights distort geometry silently instead of failing
    // loudly: one influence of weight 2 doubles the animated displacement,
    // and NaN would poison the normals too. Each per-point chunk (stride =
    // elementSize, the same layout the length guards checked) must be
    // finite and normalized; 1e-3 is the tolerance pxr's own tooling
    // accepts for slightly unnormalized weights.
    for chunk in weights.chunks_exact(influences) {
        if !chunk.iter().all(|weight| weight.is_finite())
            || (chunk.iter().sum::<f32>() - 1.0).abs() > 1e-3
        {
            return Err(format!(
                "skel jointWeights on {path} are not finite unit-weight chunks (stride {influences})"
            ));
        }
    }
    if let Some(normals) = &normals {
        if normals.len() != points.len() {
            return Err(format!(
                "skel normals length {} on {path} does not match {} points",
                normals.len(),
                points.len()
            ));
        }
    }

    let pose = Pose::from(skinning_xforms);
    // The mesh renders in its own local space, not skel space, so results map
    // back through the local-to-SkelRoot chain L: points through L⁻¹,
    // directions through its transpose, the inverse-transpose of L⁻¹.
    let local_to_skel = local_to_skel_root(prim, time)?;
    let Some(skel_to_local) = local_to_skel.inverse() else {
        return Err(format!(
            "skel local-to-SkelRoot transform is not invertible on {path}"
        ));
    };
    let dir_to_local = local_to_skel.transpose();
    if rigid {
        let Some(skinned) = skinning_resolver
            .skinned_transform(&pose, time_code)
            .map_err(|e| err(&path, e))?
        else {
            return Err(format!("skel joint influences do not resolve on {path}"));
        };
        let skinned_normals_to_local = skinned.inverse_or_max().transpose() * dir_to_local;
        *points = points
            .iter()
            .map(|point| {
                skel_to_local
                    .transform(skinned.transform_affine((*point).into()))
                    .to_f32()
            })
            .collect();
        if let Some(normals) = normals {
            *normals = normals
                .iter()
                .map(|normal| {
                    skinned_normals_to_local
                        .transform_dir((*normal).into())
                        .normalize()
                        .to_f32()
                })
                .collect();
        }
        return Ok(true);
    }
    let Some(skinned_points) = skinning_resolver
        .skinned_points(&pose, points, time_code)
        .map_err(|e| err(&path, e))?
    else {
        return Err(format!("skel joint influences do not resolve on {path}"));
    };
    *points = skinned_points
        .iter()
        .map(|point| skel_to_local.transform((*point).into()).to_f32())
        .collect();
    if let Some(normals) = normals {
        let Some(skinned_normals) = skinning_resolver
            .skinned_normals(&pose, normals, time_code)
            .map_err(|e| err(&path, e))?
        else {
            return Err(format!("skel joint influences do not resolve on {path}"));
        };
        // The crate already carried each normal through the inverse-transpose
        // of its skinning transform and normalized it; only the mapping back
        // into the mesh's local space is ours to do.
        *normals = skinned_normals
            .iter()
            .map(|normal| {
                dir_to_local
                    .transform_dir((*normal).into())
                    .normalize()
                    .to_f32()
            })
            .collect();
    }
    Ok(true)
}

/// The prim's local-to-skel-root transform: the product of the local
/// transforms from the prim up to (excluding) its SkelRoot ancestor —
/// the chain skinning results must be mapped back through. Same
/// `!resetXformStack!` rule as `values::world_transform`: a prim that
/// resets the stack does not inherit ancestor transforms, so the chain
/// restarts at it (prims above it contribute nothing). An ancestor op
/// that cannot be evaluated, or a binding with no SkelRoot ancestor at
/// all (UsdSkel requires the enclosing scope), is an error.
fn local_to_skel_root(prim: &Prim, time: Option<f64>) -> Result<Mat4d, String> {
    let path = prim.path().to_string();
    // Namespace walk (type names only, no xforms) up to the SkelRoot.
    let mut ancestry = Vec::new();
    let mut current = prim.clone();
    loop {
        let is_skel_root = current
            .type_name()
            .map_err(|e| err(&path, e))?
            .is_some_and(|name| name.as_str() == "SkelRoot");
        ancestry.push(current.clone());
        if is_skel_root {
            break;
        }
        let Some(parent) = current.parent() else {
            return Err(format!("skel binding without SkelRoot ancestor: {path}"));
        };
        current = parent;
    }
    // The SkelRoot itself is excluded: skel space is SkelRoot-relative.
    let mut acc = Mat4d::IDENTITY;
    for ancestor in ancestry.iter().rev().skip(1) {
        if values::resets_xform_stack(ancestor, time)? {
            acc = Mat4d::IDENTITY;
        }
        if let Some(matrix) = values::local_transform(ancestor, time)? {
            acc = matrix * acc;
        } else {
            return Err(format!(
                "skel xform chain has an unevaluable op on {}",
                ancestor.path()
            ));
        }
    }
    Ok(acc)
}
