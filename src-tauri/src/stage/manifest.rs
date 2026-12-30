use super::caches::{new_transform_memo, new_xform_queries, TransformMemo, XformQueries};
use super::tree::*;
use crate::mtlx::MtlxMemo;
use crate::skinning::{skel_joint_transforms_vary, SkelAnimMemo};
use crate::values::{local_transform, XformQuery};
use openusd::gf;
use openusd::sdf;
use openusd::usd::{Attribute, Stage, TimeCode};
use openusd_schemas::geom::{
    Gprim, GprimSchema, Imageable, ImageableExt, PointInstancer, PointInstancerSchema, Purpose,
    Visibility,
};
use openusd_schemas::shade::BindingCache;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

/// One node of the render manifest (Phase 2): the traversal mirrors
/// `serialize_tree` (abstract prims excluded, instance prims are leaves), and
/// `transform` is the prim's local transform at `time` in the same
/// row-major, row-vector convention as `PrimDetails::local_transform`
/// (translation in the last row); identity when the prim authors no
/// evaluable xformOpOrder.
///
/// Task 4 composition rules: prims whose computed purpose (own + inherited,
/// via the schemas `ImageableExt` walk) is `proxy` or `guide` are excluded;
/// `visible` is the computed visibility (an `invisible` opinion on the prim
/// or any imageable ancestor clears it, re-authoring `inherited` stops the
/// walk); geometry nodes (Mesh/BasisCurves/NurbsCurves/Points/Sphere/Cube/
/// Plane/Cylinder/Cylinder_1/Cone/Capsule/Capsule_1) carry
/// their composed `material:binding` target path (ancestor bindings included),
/// and `double_sided` is the
/// gprim's computed `doubleSided` (a `Plane` defaults to true) so the
/// renderer can show both faces where USD says they exist;
/// PointInstancer nodes carry one synthetic child per prototype with the
/// per-prototype instance matrices (see `prototype_children`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct RenderNode {
    pub path: Arc<str>,
    pub name: Arc<str>,
    pub type_name: Arc<str>,
    pub has_geometry: bool,
    pub animated: bool,
    /// The node's OWN geometry-defining attributes have authored time
    /// samples (Task 6 ruling's "own sampled geometry attrs"): a playback
    /// step must refetch this node's geometry. `animated` keeps its
    /// broader meaning (any motion signal, incl. ancestor transforms and
    /// instancer arrays); transform-only animated nodes keep their
    /// load-time geometry, which never changes.
    pub geometry_animated: bool,
    pub material: Option<Arc<str>>,
    /// The gprim's `doubleSided` (schema fallback included); `false` for
    /// any prim whose type is not renderable geometry.
    pub double_sided: bool,
    /// Nearest strict ancestor native instance root when this prim is inside a
    /// shared instance; `None` on instance roots and ordinary prims.
    pub instance_root: Option<String>,
    /// PointInstancer prototype paths, indexed like its synthetic children.
    pub prototype_paths: Vec<String>,
    /// Number of `protoIndices` entries selecting each prototype.
    pub prototype_instance_counts: Vec<usize>,
    pub instances: Vec<[f64; 16]>,
    pub transform: [f64; 16],
    pub visible: bool,
    pub children: Vec<RenderNode>,
}

/// The synthetic prototype-child path prefix (Task 4 controller ruling):
/// `<instancer>/__proto_<i>` addresses prototype `i`'s geometry.
pub(crate) const PROTO_PREFIX: &str = "__proto_";

/// Per-prim manifest facts that never depend on the queried time. Verified
/// time-independent in the Task 1 profile: type names, computed purpose
/// (no time parameter), material bindings (relationships), the geometry flag
/// and the authored time-samples audit (`samples_scene_motion`) re-derive
/// identically for every call at every time. Transforms and visibility are
/// cached here too, but only their static half (`static_transform`,
/// `static_visible`): when nothing on the render path samples them, the value
/// is evaluated once and reused for every queried time. Animated or
/// unevaluable ones stay `None` and the walks sample them per call. The
/// PointInstancer instance arrays are never cached — they always sample the
/// requested time.
pub(crate) struct SkeletonFacts {
    prim: openusd::usd::Prim,
    path: Arc<str>,
    name: Arc<str>,
    type_name: Arc<str>,
    renders_geometry: bool,
    /// Computed purpose is proxy/guide: the walk flattens the node's
    /// transform-possessed children up (decision is time-independent).
    excluded: bool,
    /// Has an Imageable view: only imageable prims get the per-call
    /// visibility read; non-imageable prims stay visible (fail-soft).
    imageable: bool,
    self_moves: bool,
    self_deforms: bool,
    /// The prim's local matrix when `self_moves` is false: nothing in its
    /// xformOpOrder samples, so one evaluation (at default time) holds for
    /// the whole stage. Only a static transform is cached — `None` also
    /// covers "not cacheable" (a moving prim) and `Unsupported`, so the
    /// walks fall back to a per-call `local_transform`.
    pub(crate) static_transform: Option<gf::Mat4d>,
    /// The prim's computed visibility when nothing on its render path
    /// samples `visibility`: neither the prim nor any ancestor the walk
    /// threads down is visibility-animated, so one evaluation (at default
    /// time) holds for the whole stage. `None` also covers "not cacheable",
    /// so the walks fall back to the per-call read.
    static_visible: Option<bool>,
    /// The prim's overall `visibility` attr carries authored time samples:
    /// the per-call visibility read flips across times, so the delta walk
    /// must include the prim even when nothing else about it samples.
    self_visibility_animated: bool,
    /// Composed `material:binding` target (ancestor bindings included), loaded
    /// for geometry prims exactly where the per-call walk used to look it up.
    material: Option<Arc<str>>,
    /// Computed `doubleSided`, read for geometry prims only (it is `uniform`,
    /// so the build-time value holds for every queried time).
    double_sided: bool,
    /// Composed children in walk order, abstract prims excluded (the
    /// per-call `children()` enumeration and `is_abstract` filter, once).
    children: Vec<Arc<str>>,
    kind: SkeletonKind,
}

/// Which child-producing branch the walk takes for this prim, decided at
/// build time from the prim's own composition (type instance state is not
/// time-sampleable): a PointInstancer's synthetic children, a native
/// instance's prototype expansion, or plain recursion.
enum SkeletonKind {
    Plain,
    NativeInstance { prototype: Option<sdf::Path> },
    PointInstancer { prototypes: Vec<sdf::Path> },
}

/// The stage-open manifest cache: every time-independent manifest fact,
/// built once, held in the stage-owner loop state, cleared on `Open` and on
/// every successful mutation like the MeshCache. Each manifest call reuses
/// the cached `static_transform` and `static_visible` and samples ONLY what
/// the build proved time-dependent: animated transforms, animated visibility
/// and the PointInstancer instance arrays.
pub(crate) struct ManifestSkeleton {
    /// Facts for every prim reachable from the pseudo-root plus every
    /// prototype subtree discovered along the way (native prototype roots
    /// live outside the pseudo-root namespace, so a flat map keyed by path
    /// reaches both). Values are keyed by their composed path spelling.
    pub(crate) facts: HashMap<Arc<str>, SkeletonFacts>,
    pub(crate) root_children: Vec<Arc<str>>,
    /// The unioned authored time-sample times of every animated
    /// attribute the walk found (ascending, deduped) — empty when
    /// nothing is time-sampled.
    pub(crate) time_codes: Vec<f64>,
    /// Whether a prim's RENDERED subtree (through native-instance
    /// expansions and PointInstancer prototypes) holds any time-dependent
    /// signal, own or descendant — the delta walk prunes whole subtrees
    /// without this reachability answer ever sampling them.
    pub(crate) signals: HashMap<Arc<str>, bool>,
}

impl ManifestSkeleton {
    pub(crate) fn build(
        stage: &Stage,
        mtlx_memo: &mut MtlxMemo,
    ) -> Result<ManifestSkeleton, String> {
        let mut skeleton = ManifestSkeleton {
            facts: HashMap::new(),
            root_children: Vec::new(),
            time_codes: Vec::new(),
            signals: HashMap::new(),
        };
        let mut facts = SkeletonBuild {
            pending: Vec::new(),
            skel_memo: SkelAnimMemo::new(),
            // Every attribute the walk finds with authored time samples; the
            // post-walk union below derives `time_codes` from them.
            sampled_attrs: Vec::new(),
            bindings: BindingCache::default(),
            mtlx: mtlx_memo,
        };
        let pseudo_root = stage
            .prim(sdf::Path::abs_root())
            .map_err(|e| format!("invalid pseudo-root path: {}", e))?;
        skeleton.root_children =
            build_facts(stage, &pseudo_root, &mut skeleton, &mut facts, false)?;
        // Native prototype roots (and any prototype target outside the
        // walked tree) only exist as prims once their instances composed,
        // which the walk above just did — build their facts now, feeding
        // prototypes discovered inside prototype subtrees back into the
        // same queue.
        while let Some(path) = facts.pending.pop() {
            let key: Arc<str> = Arc::from(path.to_string());
            if skeleton.facts.contains_key(key.as_ref()) {
                continue;
            }
            let prim = stage
                .prim(path.clone())
                .map_err(|e| format!("invalid prototype path '{}': {}", path, e))?;
            if !prim.is_valid().map_err(stage_err)? {
                continue;
            }
            // A prototype root reaches the build outside the walk, so the
            // recursion never threads its ancestors' visibility state: read
            // it from the stage instead.
            let ancestor_visibility_animated = ancestry_samples_visibility(stage, &path);
            build_facts(
                stage,
                &prim,
                &mut skeleton,
                &mut facts,
                ancestor_visibility_animated,
            )?;
        }
        skeleton.time_codes =
            Attribute::unioned_time_samples(&facts.sampled_attrs).map_err(stage_err)?;
        for key in skeleton.facts.keys().cloned().collect::<Vec<Arc<str>>>() {
            signal_of(&skeleton.facts, key.as_ref(), &mut skeleton.signals);
        }
        Ok(skeleton)
    }

    fn signal(&self, key: &str) -> bool {
        self.signals.get(key).copied().unwrap_or(false)
    }
}

/// Mutable state shared across one skeleton build: the prototype fixpoint
/// queue, motion audit, sampled attributes and one binding cache.
struct SkeletonBuild<'a> {
    pending: Vec<sdf::Path>,
    skel_memo: SkelAnimMemo,
    sampled_attrs: Vec<Attribute>,
    bindings: BindingCache,
    mtlx: &'a mut MtlxMemo,
}

/// Facts for one prim and (recursively) its whole subtree, inserted keyed by
/// the composed path; returns the prim's children keys in walk order, so the
/// caller can link them. Discoveries that name prims outside the walked
/// namespace accumulate in `pending` for the post-walk fixpoint.
fn build_facts(
    stage: &Stage,
    prim: &openusd::usd::Prim,
    skeleton: &mut ManifestSkeleton,
    build: &mut SkeletonBuild<'_>,
    ancestor_visibility_animated: bool,
) -> Result<Vec<Arc<str>>, String> {
    let type_name: Arc<str> = prim
        .type_name()
        .map_err(stage_err)?
        .map(|t| Arc::from(t.to_string()))
        .unwrap_or_else(|| Arc::from(""));
    let renders = renders_geometry(&type_name);
    let kind = if type_name.as_ref() == "PointInstancer" {
        // Same branch priority the per-call dispatcher had: the instancer
        // arm wins over native-instance expansion of the same prim.
        let prototypes = PointInstancer::from_prim_unchecked(prim.clone())
            .prototypes_rel()
            .forwarded_targets()
            .map_err(stage_err)?;
        build.pending.append(&mut prototypes.clone());
        SkeletonKind::PointInstancer { prototypes }
    } else if prim.is_instance().map_err(stage_err)? {
        // Native prototype roots live outside the walked namespace, so their
        // facts come from the post-walk fixpoint.
        let prototype = prim.prototype().map_err(stage_err)?;
        if let Some(path) = &prototype {
            build.pending.push(path.clone());
        }
        SkeletonKind::NativeInstance { prototype }
    } else {
        SkeletonKind::Plain
    };

    let (imageable, excluded) = match Imageable::from_prim(prim.clone()).map_err(stage_err)? {
        None => (false, false),
        Some(imageable) => (
            true,
            matches!(
                imageable.compute_purpose().map_err(stage_err)?,
                Purpose::Proxy | Purpose::Guide
            ),
        ),
    };
    let (self_moves, self_deforms, self_visibility_animated) = samples_scene_motion(
        prim,
        &type_name,
        renders,
        imageable,
        &mut build.skel_memo,
        &mut build.sampled_attrs,
    )?;
    // The walk threads this down as its `vis` force; the excluded lift and
    // the prototype expansions decide it their own way, so it is recorded
    // here as the union over the whole render path.
    let visibility_animated = ancestor_visibility_animated || self_visibility_animated;

    // Only plain prims recurse into prim children: an instance's prim
    // children are instance proxies (rendered via its prototype expansion,
    // never walked per instance) and a PointInstancer renders synthetic
    // children only. This keeps the build linear in walked prims, mirroring
    // what the per-call walk actually visits.
    let mut children = Vec::new();
    if matches!(kind, SkeletonKind::Plain) {
        for child in visible_children(prim)? {
            let child_key: Arc<str> = Arc::from(child.path().to_string());
            build_facts(stage, &child, skeleton, build, visibility_animated)?;
            children.push(child_key);
        }
    }

    // A prim whose transform samples nothing keeps one local matrix for the
    // whole stage: evaluate it once here rather than on every walk step.
    let static_transform = if self_moves {
        None
    } else {
        local_transform(prim, None)?
    };
    // Same hoist for visibility: with nothing sampling on the render path,
    // one evaluation at default time holds for every queried time.
    let static_visible = if visibility_animated {
        None
    } else {
        Some(computed_visibility(prim, imageable, None)?)
    };

    let path: Arc<str> = Arc::from(prim.path().to_string());
    let name: Arc<str> = Arc::from(prim.path().name().unwrap_or_default().to_string());
    skeleton.facts.insert(
        path.clone(),
        SkeletonFacts {
            prim: prim.clone(),
            path,
            name,
            type_name,
            renders_geometry: renders,
            excluded,
            imageable,
            self_moves,
            self_deforms,
            static_transform,
            static_visible,
            self_visibility_animated,
            material: if renders {
                resolved_material(stage, prim, &mut build.bindings, build.mtlx)
            } else {
                None
            },
            double_sided: if renders {
                gprim_double_sided(prim)
            } else {
                false
            },
            children: children.clone(),
            kind,
        },
    );
    Ok(children)
}

/// Whether any real ancestor of a prim outside the walked tree samples
/// `visibility`: a prototype root's inherited visibility feeds its whole
/// subtree, and its own ancestry (the synthetic `/__Prototype_N` chain, or
/// the instancer above a PointInstancer prototype) is not reachable from
/// the recursion. A read error answers "yes": an uncached node only
/// recomputes at the use site.
fn ancestry_samples_visibility(stage: &Stage, path: &sdf::Path) -> bool {
    let mut ancestor = path.parent();
    while let Some(parent) = ancestor {
        ancestor = parent.parent();
        let Ok(prim) = stage.prim(parent) else {
            return true;
        };
        if !prim.is_valid().unwrap_or(false) {
            return true;
        }
        match prim.attribute("visibility").num_time_samples() {
            Ok(0) => {}
            _ => return true,
        }
    }
    false
}

/// The gprim's computed `doubleSided`: the schema registry answers the
/// per-type fallback, so a `Plane` reports true with nothing authored. A read
/// error logs and answers `false`, the same fail-soft shape `direct_material`
/// uses.
fn gprim_double_sided(prim: &openusd::usd::Prim) -> bool {
    match Gprim::from_prim_unchecked(prim.clone()).double_sided() {
        Ok(value) => value.unwrap_or(false),
        Err(error) => {
            log::warn!("ignoring doubleSided at {}: {}", prim.path(), error);
            false
        }
    }
}

/// The composed material target path, the same resolution get_material_data
/// applies for a mesh (the manifest value is informational; the frontend
/// passes the mesh path to get_material_data).
fn resolved_material(
    stage: &Stage,
    prim: &openusd::usd::Prim,
    bindings: &mut BindingCache,
    mtlx_memo: &mut MtlxMemo,
) -> Option<Arc<str>> {
    match crate::materials::bound_material_target(stage, prim, bindings, mtlx_memo) {
        Ok(target) => target.map(|path| Arc::from(path.to_string())),
        Err(error) => {
            log::warn!("ignoring material binding at {}: {}", prim.path(), error);
            None
        }
    }
}

/// Exact type names the manifest treats as renderable geometry (Task 5:
/// curves tessellate to tubes, points tessellate to point clouds).
fn renders_geometry(type_name: &str) -> bool {
    matches!(
        type_name,
        "Mesh"
            | "BasisCurves"
            | "NurbsCurves"
            | "Points"
            | "Sphere"
            | "Cube"
            | "Plane"
            | "Cylinder"
            | "Cylinder_1"
            | "Cone"
            | "Capsule"
            | "Capsule_1"
    )
}

/// The sizing attributes each gprim builder reads at the requested time, so a
/// sample resizes rendered vertices. A custom attribute that happens to carry
/// one of these names on another type (`custom double size` on a Sphere) never
/// reaches a vertex and stays unrendered data.
fn sizes_geometry(type_name: &str, name: &str) -> bool {
    matches!(
        (type_name, name),
        ("Cube", "size")
            | ("Plane", "width")
            | ("Plane", "length")
            | (
                "Cylinder" | "Cylinder_1" | "Cone" | "Capsule" | "Capsule_1",
                "height"
            )
            | ("Cylinder_1" | "Capsule_1", "radiusTop")
            | ("Cylinder_1" | "Capsule_1", "radiusBottom")
    )
}

/// One attribute pass over a prim for every animated signal at once:
/// `(moves transform, deforms geometry, visibility samples)` — the
/// manifest walk previously enumerated the composed attribute list twice
/// per prim with time-sample scans over every attribute, which measured
/// as the kitchen manifest's hot spot (2745 nodes × 29 attributes).
/// `renders_geometry` is the prim's type-gated decision: a non-geometry
/// prim's primvars can never animate rendered vertices, so its primvar
/// names skip the (composed, pricey) time-sample query; `imageable`
/// likewise gates the visibility check (a non-imageable prim's visibility
/// is never computed per call).
/// Geometry deformation covers points/normals/widths and primvars
/// (Task 6 ruling 1a) plus the topology attrs tessellation reads at the
/// requested time (faceVertexCounts/faceVertexIndices/curveVertexCounts) and
/// the sizing attrs each gprim builder reads (`sizes_geometry`); transform motion covers xformOps, the
/// PointInstancer's per-instance arrays, and — third flag — overall
/// `visibility` time samples (compute_visibility stays per-call). Attributes outside any
/// family skip the time-sample query.
fn samples_scene_motion(
    prim: &openusd::usd::Prim,
    type_name: &str,
    renders_geometry: bool,
    imageable: bool,
    skel_memo: &mut SkelAnimMemo,
    sampled_attrs: &mut Vec<Attribute>,
) -> Result<(bool, bool, bool), String> {
    let is_instancer = prim
        .type_name()
        .map_err(stage_err)?
        .is_some_and(|token| token == "PointInstancer");
    let is_skel_animation = prim
        .type_name()
        .map_err(stage_err)?
        .is_some_and(|token| token == "SkelAnimation");
    let mut transform = false;
    let mut geometry = false;
    let mut visibility = false;
    // UsdSkel influence membership: a skel-bound geometry prim's points
    // can be driven by the bound animation even with no sampled primvar
    // (the only authored-name check the non-skel budget allows; the
    // resolution below runs solely on the rare hit).
    let mut skel_influences = false;
    // authored_property_names (composed authored names, no schema-declared
    // expansion) is the enumeration the manifest walk can afford — measured
    // ~27x cheaper than attributes() on Kitchen_set_instanced, and a
    // schema-declared yet unauthored attribute can never carry time samples.
    for name in prim.authored_property_names().map_err(stage_err)? {
        let name = name.as_str();
        if renders_geometry && !skel_influences && name == "primvars:skel:jointIndices" {
            skel_influences = true;
        }
        let moves_transform = name.starts_with("xformOp:")
            || (is_instancer
                && matches!(
                    name,
                    "positions" | "orientations" | "scales" | "protoIndices" | "invisibleIds"
                ));
        let deforms_geometry = renders_geometry
            && (matches!(
                name,
                "points"
                    | "normals"
                    | "widths"
                    | "radius"
                    | "faceVertexCounts"
                    | "faceVertexIndices"
                    | "curveVertexCounts"
            ) || name.starts_with("primvars:")
                || sizes_geometry(type_name, name)
                || (type_name == "NurbsCurves"
                    && matches!(name, "order" | "knots" | "pointWeights" | "ranges")));
        let visibility_samples = imageable && name == "visibility";
        if !moves_transform && !deforms_geometry && !visibility_samples {
            continue;
        }
        let attribute = prim.attribute(name);
        if attribute.num_time_samples().map_err(stage_err)? == 0 {
            continue;
        }
        sampled_attrs.push(attribute);
        if moves_transform {
            transform = true;
        }
        if deforms_geometry {
            geometry = true;
        }
        if visibility_samples {
            visibility = true;
        }
    }
    if skel_influences {
        // A broken skel binding fails soft here (mirrors direct_material):
        // the flag only controls refetching, and tessellation reports the
        // binding error when the geometry is actually fetched.
        match skel_joint_transforms_vary(prim, skel_memo) {
            Ok(varying) => geometry |= varying,
            Err(error) => log::warn!("ignoring skel binding at {}: {}", prim.path(), error),
        }
    }
    // A SkelAnimation's joint transform samples drive bound geometry through
    // the skinning path, so they are authored codes playback can resolve even
    // though none of them matches a scene-motion family above.
    if is_skel_animation {
        for name in ["translations", "rotations", "scales"] {
            let attribute = prim.attribute(name);
            if attribute.num_time_samples().map_err(stage_err)? > 0 {
                sampled_attrs.push(attribute);
            }
        }
    }
    Ok((transform, geometry, visibility))
}

/// Whether the rendered subtree rooted at `key` carries any time-dependent
/// signal — the prim's own motion/deformation/visibility sampling or any
/// descendant's, through the two synthetic child sources (native-instance
/// expansions draw the prototype's CHILDREN, so only they feed the signal;
/// a PointInstancer's synthetic child draws the prototype ROOT itself, so
/// its own signal counts). USD composition is acyclic, so the recursion
/// terminates; the pre-seeded false guards a pathological cycle fail-soft.
fn signal_of(
    facts: &HashMap<Arc<str>, SkeletonFacts>,
    key: &str,
    memo: &mut HashMap<Arc<str>, bool>,
) -> bool {
    if let Some(cached) = memo.get(key) {
        return *cached;
    }
    memo.insert(Arc::from(key), false);
    let Some(fact) = facts.get(key) else {
        return false;
    };
    let mut signal = fact.self_moves || fact.self_deforms || fact.self_visibility_animated;
    let descendants: Vec<Arc<str>> = match &fact.kind {
        SkeletonKind::Plain => fact.children.to_vec(),
        SkeletonKind::NativeInstance { prototype } => {
            // The prototype ROOT is consumed like a child: its self_moves
            // lifts the copies' animated flag, its own sampled visibility
            // flips every copy's computed visibility (the copies are its
            // descendants), and its deforms drive the instance node's own
            // geometry — so its signals must count for the instance even
            // when the instance prim's composed attrs miss them.
            let mut descendants = Vec::new();
            if let Some(path) = prototype {
                let prototype_key: Arc<str> = Arc::from(path.to_string());
                descendants.push(prototype_key.clone());
                if let Some(proto) = facts.get(prototype_key.as_ref()) {
                    descendants.extend(proto.children.iter().cloned());
                }
            }
            descendants
        }
        SkeletonKind::PointInstancer { prototypes } => prototypes
            .iter()
            .map(|path| Arc::from(path.to_string()))
            .collect(),
    };
    for descendant in &descendants {
        signal |= signal_of(facts, descendant.as_ref(), memo);
    }
    memo.insert(Arc::from(key), signal);
    signal
}

/// One synthetic RenderNode per PointInstancer prototype, in `prototypes`
/// order (controller ruling): the child's path is `<instancer>/__proto_<i>`,
/// its type/geometry/material come from the prototype prim, and its
/// `instances` hold that prototype's instance matrices at `time`. Per the
/// UsdGeomPointInstancer contract (pinned by the schemas doc), an instance
/// transform in the instancer's local space is the prototype root's local
/// xform, then scale, then orientation, then position — most local first —
/// so in the row-vector convention: proto_xform * S * R * T. The instancer
/// node's own `transform` carries the instancer's local xform, which the
/// frontend applies least locally.
///
/// `walk` selects the per-prototype SUBTREE builder and the zero-instance
/// wrapper policy: a full-manifest walk uses full subtrees and skips
/// zero-instance prototypes; a delta walk always keeps zero-instance
/// wrappers in the output with `instances: []` and `visible: false`, so
/// the frontend's in-place update hides a count that dropped to zero —
/// the pinned invariant that a delta-present instancer carries every
/// synthetic child wrapper. Within a delta walk, a synthetic child whose
/// own `animated` flag is set (its descendant InstancedMeshes re-derive
/// their per-instance matrices from the threaded context every step) or a
/// visibility-forced walk (whose descendants' baked visible flags may
/// flip) keeps the FULL subtree, while a connector filters to its
/// signal-bearing nodes.
#[derive(Clone, Copy)]
enum ProtoWalk {
    /// The full manifest walk: full subtrees, no zero-instance wrappers.
    Full,
    /// Delta over an instancer whose context moves: full subtrees, and
    /// zero-instance wrappers as hide carriers.
    DeltaFull,
    /// Delta connector: filtered subtrees (`vis` is the delta walk's
    /// visibility force), zero-instance wrappers as hide carriers.
    DeltaFiltered { vis: bool },
}

fn prototype_children(
    skeleton: &ManifestSkeleton,
    prim: &openusd::usd::Prim,
    prototypes: &[sdf::Path],
    time: Option<f64>,
    instancer_moves: bool,
    ctx: &mut WalkCtx<'_>,
    walk: ProtoWalk,
) -> Result<Vec<RenderNode>, String> {
    let instancer = PointInstancer::from_prim_unchecked(prim.clone());
    let time_code = time.map(TimeCode::new);
    let proto_indices = instancer
        .proto_indices_at(time_code)
        .map_err(stage_err)?
        .unwrap_or_default();
    let positions = instancer
        .positions_at(time_code)
        .map_err(stage_err)?
        .unwrap_or_default();
    // Schema orientations is quath[]; orientationsf preferred when its earliest/default value is non-empty
    let (use_float_orient, _) = instancer
        .uses_orientationsf()
        .map_err(|e| format!("PointInstancer orientations on {}: {}", prim.path(), e))?;
    let orientations: Vec<[f64; 4]> = if use_float_orient {
        instancer
            .orientationsf_at(time_code)
            .map_err(|e| format!("PointInstancer orientations on {}: {}", prim.path(), e))?
            .unwrap_or_default()
            .into_iter()
            .map(|q| [q.w as f64, q.x as f64, q.y as f64, q.z as f64])
            .collect()
    } else {
        match instancer
            .orientations_at(time_code)
            .map_err(|e| format!("PointInstancer orientations on {}: {}", prim.path(), e))?
        {
            Some(values) => values
                .into_iter()
                .map(|q| {
                    [
                        q.w.to_f32() as f64,
                        q.x.to_f32() as f64,
                        q.y.to_f32() as f64,
                        q.z.to_f32() as f64,
                    ]
                })
                .collect(),
            // Files authored with quatf[] where the schema declares quath[]
            // are rejected by the schema getter; read the raw array instead.
            None => instancer
                .orientations_attr()
                .get_at::<Vec<gf::Quatf>>(time_code)
                .map_err(|e| format!("PointInstancer orientations on {}: {}", prim.path(), e))?
                .unwrap_or_default()
                .into_iter()
                .map(|q| [q.w as f64, q.x as f64, q.y as f64, q.z as f64])
                .collect(),
        }
    };
    let scales = instancer
        .scales_at(time_code)
        .map_err(stage_err)?
        .unwrap_or_default();
    let invisible_ids = instancer
        .invisible_ids_at(time_code)
        .map_err(stage_err)?
        .unwrap_or_default();
    let ids = instancer
        .ids_at(time_code)
        .map_err(|e| format!("PointInstancer ids on {}: {}", prim.path(), e))?;

    let mut children = Vec::with_capacity(prototypes.len());
    for (index, prototype_path) in prototypes.iter().enumerate() {
        // A prototype target that composed no prototype renders nothing (the
        // walk used to skip it through an is_valid check); skeleton build
        // leaves such paths without facts.
        let Some(prototype) = skeleton.facts.get(prototype_path.as_str()) else {
            continue;
        };
        // An excluded prototype ROOT still emits its synthetic node (with
        // its own geometry suppressed): descendants traverse with their own
        // computed purpose deciding, mirroring render_children's Exclude
        // arm for ordinary parents. The root's geometry must not draw, so
        // has_geometry clears when the root is excluded. Purpose is a
        // cached fact; visibility samples the requested time (the root's own
        // flag is evaluated per instance, never from the build's cache).
        let (excluded, visible) = if prototype.excluded {
            (true, true)
        } else {
            (
                false,
                computed_visibility(&prototype.prim, prototype.imageable, time)?,
            )
        };
        let type_name = prototype.type_name.clone();
        // A prototype root whose own xformOpOrder samples moves: the build
        // leaves its static transform unset, so the per-time read stands in.
        let proto_xform = node_transform(prototype, time, ctx.transforms, ctx.queries)?;
        // The prototype root's own xform is folded into every
        // instance matrix, so sampled proto xformOps animate the
        // child as much as the instancer's own arrays do.
        let proto_renders_geometry = prototype.renders_geometry;
        let (proto_moves, proto_deforms) = (prototype.self_moves, prototype.self_deforms);
        let animated = instancer_moves || proto_moves || (proto_renders_geometry && proto_deforms);
        // The synthetic node fetches the prototype ROOT's geometry (the
        // one cache entry keyed by its resolved path), so only the root's
        // own sampled geometry attrs count here — its descendants carry
        // their own per-node flags from the walked subtree below.
        let geometry_animated = proto_renders_geometry && proto_deforms;
        // The delta subtree filter only applies to a connector synthetic
        // child (nothing of its own animates): an animated one re-derives
        // every descendant matrix per step, and a visibility-forced walk
        // carries stale baked visible flags, so both stay full.
        let mode = match walk {
            ProtoWalk::Full | ProtoWalk::DeltaFull => SubtreeMode::Full,
            ProtoWalk::DeltaFiltered { vis } => {
                if animated || vis {
                    SubtreeMode::Full
                } else {
                    SubtreeMode::DeltaFiltered { vis: false }
                }
            }
        };
        let emit_empty = !matches!(walk, ProtoWalk::Full);
        let mut instances = Vec::with_capacity(proto_indices.len());
        for (i, &proto_index) in proto_indices.iter().enumerate() {
            if proto_index < 0
                || proto_index as usize != index
                || invisible_ids.contains(
                    &ids.as_ref()
                        .and_then(|arr| arr.get(i))
                        .copied()
                        .unwrap_or(i as i64),
                )
            {
                continue;
            }
            let scale = scales
                .get(i)
                .map(|s| gf::Mat4d::scale([s.x as f64, s.y as f64, s.z as f64]))
                .unwrap_or(gf::Mat4d::IDENTITY);
            let rotation = orientations
                .get(i)
                .map(|q| gf::Mat4d::from_quat(*q))
                .unwrap_or(gf::Mat4d::IDENTITY);
            let translation = positions
                .get(i)
                .map(|p| gf::Mat4d::translation([p.x as f64, p.y as f64, p.z as f64]))
                .unwrap_or(gf::Mat4d::IDENTITY);
            instances.push((proto_xform * scale * rotation * translation).0);
        }
        if instances.is_empty() && !emit_empty {
            continue;
        }
        let synthetic_path = format!("{}/{}{}", prim.path(), PROTO_PREFIX, index);
        let synthetic_prims_path = sdf::try_into_path(synthetic_path.as_str())
            .map_err(|e| format!("invalid synthetic prototype path: {}", e))?;
        // A zero-instance wrapper is the hide carrier (visible: false,
        // no subtree): the frontend sets its wrapper invisible, which
        // cascades to threaded descendants; the count returns when the
        // instancer re-emits it with instances.
        let (visible, mut prototype_children) = if instances.is_empty() {
            (false, Vec::new())
        } else {
            (
                visible,
                build_subtree(mode, skeleton, &prototype.children, time, animated, ctx)?,
            )
        };
        rebase_render_paths(
            &mut prototype_children,
            prototype_path,
            &synthetic_prims_path,
        )?;
        let prototype_path_str = prototype_path.to_string();
        assign_prototype_instance_roots(
            &mut prototype_children,
            &synthetic_path,
            &prototype_path_str,
            false,
        );
        children.push(RenderNode {
            path: Arc::from(synthetic_path),
            name: Arc::from(format!("{}{}", PROTO_PREFIX, index)),
            material: resolved_material(prim.stage(), &prototype.prim, &mut ctx.bindings, ctx.mtlx),
            double_sided: if proto_renders_geometry {
                prototype.double_sided
            } else {
                false
            },
            instance_root: None,
            prototype_paths: Vec::new(),
            prototype_instance_counts: Vec::new(),
            instances,
            // The instance matrices are already in instancer-local
            // space; the prototype's own xform is folded into them.
            transform: gf::Mat4d::IDENTITY.0,
            visible,
            has_geometry: renders_geometry(&type_name) && !excluded,
            type_name,
            animated,
            geometry_animated,
            children: prototype_children,
        });
    }
    Ok(children)
}

fn rebase_render_paths(
    nodes: &mut [RenderNode],
    old_prefix: &sdf::Path,
    new_prefix: &sdf::Path,
) -> Result<(), String> {
    for node in nodes {
        let path = sdf::try_into_path(node.path.as_ref())
            .map_err(|e| format!("invalid render path '{}': {}", node.path, e))?;
        let rebased = path
            .replace_prefix(old_prefix, new_prefix)
            .ok_or_else(|| format!("render path '{}' is outside {}", node.path, old_prefix))?;
        node.path = Arc::from(rebased.to_string());
        rebase_render_paths(&mut node.children, old_prefix, new_prefix)?;
    }
    Ok(())
}

/// Rendered prototype subtrees memoized during one manifest walk, keyed by
/// (prototype path, ancestor-moves, walk mode): identical compositions
/// share one prototype, so the tree is walked once and cloned per
/// instance. The ancestor-moves variant of the animated flag keeps the
/// two states apart, and the walk mode keeps a full-walk entry from being
/// reused by a filtered delta walk (or vice versa) within one request.
type PrototypeMemo = HashMap<(sdf::Path, bool, SubtreeMode), Vec<RenderNode>>;

/// Per-walk state threaded through the manifest recursion: the prototype
/// subtrees this call already built, and the owner's (prim, time) -> matrix
/// memo. They travel together because every level of the walk needs both.
pub(crate) struct WalkCtx<'a> {
    prototypes: PrototypeMemo,
    transforms: &'a mut TransformMemo,
    queries: &'a mut XformQueries,
    /// Binding cache for prototype-root resolutions within one walk.
    bindings: BindingCache,
    /// Stage-owned MaterialX declaration memo, reused across walks.
    mtlx: &'a mut MtlxMemo,
}

impl<'a> WalkCtx<'a> {
    pub(crate) fn new(
        transforms: &'a mut TransformMemo,
        queries: &'a mut XformQueries,
        mtlx: &'a mut MtlxMemo,
    ) -> Self {
        Self {
            prototypes: PrototypeMemo::new(),
            transforms,
            queries,
            bindings: BindingCache::default(),
            mtlx,
        }
    }
}

/// Which walk builds a prototype subtree: the full walk (every node) or
/// the delta walk filtered to signal-bearing nodes. `vis` is the delta
/// walk's visibility force — see `delta_children`.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum SubtreeMode {
    Full,
    DeltaFiltered { vis: bool },
}

fn build_subtree(
    mode: SubtreeMode,
    skeleton: &ManifestSkeleton,
    children: &[Arc<str>],
    time: Option<f64>,
    ancestor_moves: bool,
    ctx: &mut WalkCtx<'_>,
) -> Result<Vec<RenderNode>, String> {
    match mode {
        SubtreeMode::Full => render_children(skeleton, children, time, ancestor_moves, ctx),
        SubtreeMode::DeltaFiltered { vis } => {
            delta_children(skeleton, children, time, ancestor_moves, ctx, false, vis)
        }
    }
}

fn native_prototype_children(
    skeleton: &ManifestSkeleton,
    instance: &openusd::usd::Prim,
    prototype: Option<&sdf::Path>,
    time: Option<f64>,
    ancestor_moves: bool,
    ctx: &mut WalkCtx<'_>,
    mode: SubtreeMode,
) -> Result<Vec<RenderNode>, String> {
    let Some(prototype_path) = prototype else {
        return Ok(Vec::new());
    };
    // The prototype subtree is identical for every instance sharing one
    // prototype (pcp mints the prototype exactly when compositions agree),
    // so its rendered tree is walked once per (prototype, ancestor-moves,
    // walk mode) and cloned per instance — only the path rebase differs.
    // The memo is per-call state: its entries hold sampled transforms and
    // visibility, so they must not outlive the manifest call that built them.
    let memo_key = (prototype_path.clone(), ancestor_moves, mode);
    // Taken out of the ctx before the miss arm rebuilds it: the arm needs the
    // whole ctx mutably.
    let cached = ctx.prototypes.get(&memo_key).cloned();
    let mut raw = match cached {
        Some(children) => children,
        None => {
            let prototype = skeleton.facts.get(prototype_path.as_str()).ok_or_else(|| {
                format!(
                    "cached manifest facts missing for prototype {}",
                    prototype_path
                )
            })?;
            let moves = ancestor_moves || prototype.self_moves;
            let children = build_subtree(mode, skeleton, &prototype.children, time, moves, ctx)?;
            ctx.prototypes.insert(memo_key.clone(), children.clone());
            children
        }
    };
    rebase_render_paths(&mut raw, prototype_path, instance.path())?;
    let instance_path = instance.path().to_string();
    let prototype_path_str = prototype_path.to_string();
    assign_prototype_instance_roots(&mut raw, &instance_path, &prototype_path_str, true);
    Ok(raw)
}

/// Maps prototype-local `instance_root` values to the concrete instance after
/// paths are rebased. `fill_none` tags nodes inside a native instance subtree;
/// PointInstancer prototype copies keep `None` unless they sit in an inner
/// native instance.
fn assign_prototype_instance_roots(
    nodes: &mut [RenderNode],
    instance_path: &str,
    prototype_path: &str,
    fill_none: bool,
) {
    let prototype_prefix = format!("{}/", prototype_path);
    for node in nodes {
        match node.instance_root.as_deref() {
            None => {
                if fill_none {
                    node.instance_root = Some(instance_path.to_string());
                }
            }
            Some(root) if root == prototype_path => {
                node.instance_root = Some(instance_path.to_string());
            }
            Some(root) => {
                if let Some(rest) = root.strip_prefix(&prototype_prefix) {
                    node.instance_root = Some(format!("{}/{}", instance_path, rest));
                }
            }
        }
        assign_prototype_instance_roots(
            &mut node.children,
            instance_path,
            prototype_path,
            fill_none,
        );
    }
}

fn point_instancer_fields(
    facts: &SkeletonFacts,
    time: Option<f64>,
) -> Result<(Vec<String>, Vec<usize>), String> {
    let SkeletonKind::PointInstancer { prototypes } = &facts.kind else {
        return Ok((Vec::new(), Vec::new()));
    };
    let instancer = PointInstancer::from_prim_unchecked(facts.prim.clone());
    let proto_indices = instancer
        .proto_indices_at(time.map(TimeCode::new))
        .map_err(stage_err)?
        .unwrap_or_default();
    let prototype_paths = prototypes.iter().map(|p| p.to_string()).collect::<Vec<_>>();
    let prototype_instance_counts = prototype_paths
        .iter()
        .enumerate()
        .map(|(index, _)| {
            proto_indices
                .iter()
                .filter(|&&proto_index| proto_index == index as i32)
                .count()
        })
        .collect();
    Ok((prototype_paths, prototype_instance_counts))
}

fn render_node_children(
    skeleton: &ManifestSkeleton,
    facts: &SkeletonFacts,
    time: Option<f64>,
    ancestor_moves: bool,
    ctx: &mut WalkCtx<'_>,
    child_instance_root: Option<String>,
) -> Result<Vec<RenderNode>, String> {
    match &facts.kind {
        SkeletonKind::PointInstancer { prototypes } => prototype_children(
            skeleton,
            &facts.prim,
            prototypes,
            time,
            ancestor_moves,
            ctx,
            ProtoWalk::Full,
        ),
        SkeletonKind::NativeInstance { prototype } => native_prototype_children(
            skeleton,
            &facts.prim,
            prototype.as_ref(),
            time,
            ancestor_moves,
            ctx,
            SubtreeMode::Full,
        ),
        SkeletonKind::Plain => render_children_inner(
            skeleton,
            &facts.children,
            time,
            ancestor_moves,
            ctx,
            child_instance_root,
        ),
    }
}

pub(crate) fn render_children(
    skeleton: &ManifestSkeleton,
    children: &[Arc<str>],
    time: Option<f64>,
    ancestor_moves: bool,
    ctx: &mut WalkCtx<'_>,
) -> Result<Vec<RenderNode>, String> {
    render_children_inner(skeleton, children, time, ancestor_moves, ctx, None)
}

fn render_children_inner(
    skeleton: &ManifestSkeleton,
    children: &[Arc<str>],
    time: Option<f64>,
    ancestor_moves: bool,
    ctx: &mut WalkCtx<'_>,
    parent_instance_root: Option<String>,
) -> Result<Vec<RenderNode>, String> {
    let mut nodes = Vec::new();
    for child in children {
        let facts = skeleton
            .facts
            .get(child.as_ref())
            .ok_or_else(|| format!("cached manifest facts missing for prim {}", child))?;
        let deforms = facts.renders_geometry && facts.self_deforms;
        let moves = ancestor_moves || facts.self_moves;
        let transform = node_transform(facts, time, ctx.transforms, ctx.queries)?;
        let is_instance = matches!(facts.kind, SkeletonKind::NativeInstance { .. });
        let child_instance_root = if is_instance {
            Some(child.to_string())
        } else {
            parent_instance_root.clone()
        };
        if facts.excluded {
            // Purpose proxy/guide is a cached fact: the prim itself emits
            // nothing and its descendants flatten up with its transform
            // composed in — but they still need this call's sampling.
            let mut descendants =
                render_node_children(skeleton, facts, time, moves, ctx, child_instance_root)?;
            for descendant in &mut descendants {
                descendant.transform = (transform * gf::Mat4d(descendant.transform)).0;
            }
            nodes.extend(descendants);
            continue;
        }
        // Visibility is time-dependent by USD semantics — the cached value
        // only stands in when the build proved nothing on the render path
        // samples it.
        let visible = node_visible(facts, time, false)?;
        let node_children =
            render_node_children(skeleton, facts, time, moves, ctx, child_instance_root)?;
        let (prototype_paths, prototype_instance_counts) = point_instancer_fields(facts, time)?;
        let node = RenderNode {
            material: facts.material.clone(),
            double_sided: facts.double_sided,
            path: child.clone(),
            name: facts.name.clone(),
            has_geometry: facts.renders_geometry,
            type_name: facts.type_name.clone(),
            animated: deforms || moves,
            geometry_animated: deforms,
            instance_root: parent_instance_root.clone(),
            prototype_paths,
            prototype_instance_counts,
            instances: Vec::new(),
            transform: transform.0,
            visible,
            children: node_children,
        };
        nodes.push(node);
    }
    Ok(nodes)
}

/// The time-delta manifest walk (playback/scrub): emits ONLY nodes with a
/// time-dependent signal — sampled xformOps, sampled geometry attrs,
/// sampled overall visibility, or (through self_moves) a PointInstancer's
/// sampled arrays — plus the CONNECTOR ancestors an in-place update needs.
/// The frontend applies node transforms as LOCAL matrices, so static
/// descendants of a moving prim follow their parent for free; a subtree
/// with no signal anywhere is skipped whole, never sampled.
///
/// `force` covers the one exception: a purpose-proxy/guide (excluded) prim
/// emits nothing itself and lifts its descendants with its transform
/// composed into their LOCAL matrices — when IT moves (or its own
/// visibility samples, flipping the lifted descendants' computed
/// visibility), those descendants must ride along. Force applies per
/// level only: once a node is emitted as a real object, its static
/// children follow through three.js parenting, so it never propagates
/// past a plain node (only through excluded chains, which keep composing).
///
/// `vis` propagates without bound: the full walk bakes each node's
/// INHERITED computed visibility into its `visible` flag, so whenever an
/// ancestor's visibility samples, every descendant's baked flag can flip
/// with time — they all ride the delta with a freshly computed `visible`,
/// through instance expansions and prototype subtrees alike.
pub(crate) fn delta_children(
    skeleton: &ManifestSkeleton,
    children: &[Arc<str>],
    time: Option<f64>,
    ancestor_moves: bool,
    ctx: &mut WalkCtx<'_>,
    force: bool,
    vis: bool,
) -> Result<Vec<RenderNode>, String> {
    delta_children_inner(
        skeleton,
        children,
        time,
        ctx,
        DeltaWalkOptions {
            ancestor_moves,
            force,
            vis,
            parent_instance_root: None,
        },
    )
}

struct DeltaWalkOptions {
    ancestor_moves: bool,
    force: bool,
    vis: bool,
    parent_instance_root: Option<String>,
}

fn delta_children_inner(
    skeleton: &ManifestSkeleton,
    children: &[Arc<str>],
    time: Option<f64>,
    ctx: &mut WalkCtx<'_>,
    opts: DeltaWalkOptions,
) -> Result<Vec<RenderNode>, String> {
    let parent_instance_root = opts.parent_instance_root;
    let force = opts.force;
    let vis = opts.vis;
    let ancestor_moves = opts.ancestor_moves;
    let mut nodes = Vec::with_capacity(children.len());
    for child in children {
        let facts = skeleton
            .facts
            .get(child.as_ref())
            .ok_or_else(|| format!("cached manifest facts missing for prim {}", child))?;
        let deforms = facts.renders_geometry && facts.self_deforms;
        let self_animated = facts.self_moves || deforms || facts.self_visibility_animated;
        if !(force || vis || self_animated || skeleton.signal(child)) {
            continue;
        }
        let moves = ancestor_moves || facts.self_moves;
        let transform = node_transform(facts, time, ctx.transforms, ctx.queries)?;
        let is_instance = matches!(facts.kind, SkeletonKind::NativeInstance { .. });
        let child_instance_root = if is_instance {
            Some(child.to_string())
        } else {
            parent_instance_root.clone()
        };
        if facts.excluded {
            // The lift composes this transform into the descendants' local
            // matrices, so its own motion forces the whole level along; its
            // own visibility samples flip the lifted descendants' computed
            // visibility, so they ride along too.
            let mut descendants = delta_node_children(
                skeleton,
                facts,
                time,
                ctx,
                DeltaWalkOptions {
                    ancestor_moves: moves,
                    force: force || facts.self_moves || facts.self_visibility_animated,
                    vis,
                    parent_instance_root: child_instance_root,
                },
            )?;
            for descendant in &mut descendants {
                descendant.transform = (transform * gf::Mat4d(descendant.transform)).0;
            }
            nodes.extend(descendants);
            continue;
        }
        // Visibility is time-dependent by USD semantics — the cached value
        // only stands in while no ancestor forces `vis` and the build could
        // cache it.
        let visible = node_visible(facts, time, vis)?;
        let node_children = delta_node_children(
            skeleton,
            facts,
            time,
            ctx,
            DeltaWalkOptions {
                ancestor_moves: moves,
                force: false,
                vis: vis || facts.self_visibility_animated,
                parent_instance_root: child_instance_root,
            },
        )?;
        let (prototype_paths, prototype_instance_counts) = point_instancer_fields(facts, time)?;
        let node = RenderNode {
            material: facts.material.clone(),
            double_sided: facts.double_sided,
            path: child.clone(),
            name: facts.name.clone(),
            has_geometry: facts.renders_geometry,
            type_name: facts.type_name.clone(),
            animated: deforms || moves,
            geometry_animated: deforms,
            instance_root: parent_instance_root.clone(),
            prototype_paths,
            prototype_instance_counts,
            instances: Vec::new(),
            transform: transform.0,
            visible,
            children: node_children,
        };
        nodes.push(node);
    }
    Ok(nodes)
}

fn delta_node_children(
    skeleton: &ManifestSkeleton,
    facts: &SkeletonFacts,
    time: Option<f64>,
    ctx: &mut WalkCtx<'_>,
    opts: DeltaWalkOptions,
) -> Result<Vec<RenderNode>, String> {
    match &facts.kind {
        SkeletonKind::PointInstancer { prototypes } => {
            // emit_all: the frontend hides a delta instancer's absent
            // synthetic children, so whenever the instancer node itself is
            // in the delta every currently-drawn child must come along.
            let emit_all =
                opts.force || facts.self_moves || facts.self_visibility_animated || opts.vis;
            if !emit_all && !prototypes.iter().any(|path| skeleton.signal(path.as_str())) {
                return Ok(Vec::new());
            }
            delta_prototype_children(
                skeleton,
                &facts.prim,
                prototypes,
                time,
                opts.ancestor_moves,
                ctx,
                opts.vis,
            )
        }
        SkeletonKind::NativeInstance { prototype } => {
            // `force` must thread: an excluded native instance lifts its
            // copies with the excluded chain's transform composed in, so
            // when the chain moves the copies must ride with rebuilt local
            // matrices. The prototype ROOT's own visibility samples flip
            // every copy's computed visibility even when the instance
            // prim's composed attrs miss them.
            let root_vis = prototype
                .as_ref()
                .and_then(|path| skeleton.facts.get(path.as_str()))
                .is_some_and(|proto| proto.self_visibility_animated);
            native_prototype_children(
                skeleton,
                &facts.prim,
                prototype.as_ref(),
                time,
                opts.ancestor_moves,
                ctx,
                SubtreeMode::DeltaFiltered {
                    vis: opts.vis || opts.force || root_vis,
                },
            )
        }
        SkeletonKind::Plain => delta_children_inner(skeleton, &facts.children, time, ctx, opts),
    }
}

/// Delta walk over one PointInstancer's synthetic children. When the
/// instancer's context moves (`instancer_moves` — its own sampled arrays
/// or any sampled ancestor xform), every synthetic child and its whole
/// subtree re-derive per step, so the full walk output IS the delta.
/// Otherwise the instancer sits in the delta as a connector (an
/// excluded-ancestor lift, its own visibility samples, or a prototype
/// subtree carrying a signal): then every synthetic child wrapper is
/// emitted — zero-instance ones included, as `visible: false` hide
/// carriers, so the frontend's in-place update hides a count that dropped
/// — with non-animated subtrees filtered to their signal-bearing nodes.
fn delta_prototype_children(
    skeleton: &ManifestSkeleton,
    prim: &openusd::usd::Prim,
    prototypes: &[sdf::Path],
    time: Option<f64>,
    instancer_moves: bool,
    ctx: &mut WalkCtx<'_>,
    vis: bool,
) -> Result<Vec<RenderNode>, String> {
    let walk = if instancer_moves {
        ProtoWalk::DeltaFull
    } else {
        ProtoWalk::DeltaFiltered { vis }
    };
    prototype_children(skeleton, prim, prototypes, time, instancer_moves, ctx, walk)
}

/// Computed visibility at the requested time — the per-time imageable
/// query (Task 1: compute_visibility must stay per-time; only the build's
/// `static_visible` may stand in for it). Non-imageable prims stay visible,
/// matching the old renderable_state semantics).
fn computed_visibility(
    prim: &openusd::usd::Prim,
    imageable: bool,
    time: Option<f64>,
) -> Result<bool, String> {
    if !imageable {
        return Ok(true);
    }
    let imageable = Imageable::from_prim(prim.clone())
        .map_err(stage_err)?
        .ok_or_else(|| {
            format!(
                "imageable view missing for {} at manifest cache build",
                prim.path()
            )
        })?;
    Ok(imageable
        .compute_visibility(time.map(TimeCode::new))
        .map_err(stage_err)?
        != Visibility::Invisible)
}

/// The node's `visible` flag: the build's static value unless the walk is
/// forcing visibility down this level (`forced`, the delta walk's `vis`),
/// else the per-call read.
fn node_visible(facts: &SkeletonFacts, time: Option<f64>, forced: bool) -> Result<bool, String> {
    match facts.static_visible {
        Some(visible) if !forced => Ok(visible),
        _ => computed_visibility(&facts.prim, facts.imageable, time),
    }
}

/// The node's local matrix at `time`: the build's static value when the prim's
/// xformOps author no samples, else the memoized per-time read. `Unsupported`
/// keeps the old use-site fallback (identity).
fn node_transform(
    facts: &SkeletonFacts,
    time: Option<f64>,
    transforms: &mut TransformMemo,
    queries: &mut XformQueries,
) -> Result<gf::Mat4d, String> {
    if let Some(matrix) = facts.static_transform {
        return Ok(matrix);
    }
    let path = facts.path.as_ref();
    if let Some(matrix) = transforms.get(path, time) {
        return Ok(*matrix);
    }
    if !queries.contains_key(path) {
        queries.insert(facts.path.clone(), XformQuery::new(&facts.prim));
    }
    let query = queries
        .get_mut(path)
        .ok_or_else(|| format!("xform query missing for {}", path))?;
    let matrix = query.local_transform(time)?.unwrap_or(gf::Mat4d::IDENTITY);
    transforms.insert(
        facts.path.clone(),
        time,
        matrix,
        std::mem::size_of::<gf::Mat4d>(),
    );
    Ok(matrix)
}

pub fn serialize_render_manifest(
    stage: &Stage,
    time: Option<f64>,
) -> Result<Vec<RenderNode>, String> {
    // The stage-owner thread builds the skeleton once per stage-open and
    // reuses it; this free entry point (used by tests and any direct caller)
    // rebuilds it per call so the walk stays self-contained. Output shape
    // and semantics are unchanged either way — a pure perf refactor.
    let mut transforms = new_transform_memo();
    let mut queries = new_xform_queries();
    let mut mtlx = MtlxMemo::new();
    let skeleton = ManifestSkeleton::build(stage, &mut mtlx)?;
    transforms.reserve(time, skeleton.facts.len());
    let mut ctx = WalkCtx::new(&mut transforms, &mut queries, &mut mtlx);
    render_children(&skeleton, &skeleton.root_children, time, false, &mut ctx)
}

pub fn serialize_animated_manifest(
    stage: &Stage,
    time: Option<f64>,
) -> Result<Vec<RenderNode>, String> {
    let mut transforms = new_transform_memo();
    let mut queries = new_xform_queries();
    let mut mtlx = MtlxMemo::new();
    let skeleton = ManifestSkeleton::build(stage, &mut mtlx)?;
    transforms.reserve(time, skeleton.facts.len());
    let mut ctx = WalkCtx::new(&mut transforms, &mut queries, &mut mtlx);
    delta_children(
        &skeleton,
        &skeleton.root_children,
        time,
        false,
        &mut ctx,
        false,
        false,
    )
}
