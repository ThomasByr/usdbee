use super::caches::{MeshCache, PoseFrameCache, TransformMemo, XformQueries};
use super::manifest::{delta_children, ManifestSkeleton, RenderNode, WalkCtx};
use super::resolve::{geometry_bytes, ResolveMemo};
use crate::skinning::SkelCache;
use openusd::usd::Stage;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Framed multi-slot geometry response (Phase 2.5 Task 3): little-endian
/// u32 batch magic "USBG" (0x5553_4247), version 1, slot count, then per
/// slot a status (0 ok / 1 err) + byte length + bytes, padded with zeros
/// to a 4-byte multiple. The padding keeps every slot payload (and thus
/// the next slot header) at a 4-byte-aligned offset, which the frontend
/// typed-array views in decodeGeometry require; the length field stays
/// the real payload length and the decoder skips the padding itself.
/// Mirrored by src/lib/render/geometryDecoder.ts.
const BATCH_MAGIC: u32 = 0x5553_4247;
const BATCH_VERSION: u32 = 1;

pub(crate) fn frame_batch<S: AsRef<[u8]>>(slots: Vec<Result<S, String>>) -> Vec<u8> {
    let payload: usize = slots
        .iter()
        .map(|slot| match slot {
            Ok(bytes) => bytes.as_ref().len(),
            Err(error) => error.len(),
        })
        .sum();
    let mut out = Vec::with_capacity(12 + slots.len() * 8 + payload);
    write_batch(&mut out, &slots);
    out
}

/// The batch envelope and its slots, written straight into `out`: the pose
/// frame calls this last so its geometry lands in the final buffer instead of
/// a batch buffer that is then copied behind the node table.
fn write_batch<S: AsRef<[u8]>>(out: &mut Vec<u8>, slots: &[Result<S, String>]) {
    out.extend(BATCH_MAGIC.to_le_bytes());
    out.extend(BATCH_VERSION.to_le_bytes());
    out.extend((slots.len() as u32).to_le_bytes());
    for slot in slots {
        match slot {
            Ok(bytes) => {
                let bytes = bytes.as_ref();
                out.extend(0u32.to_le_bytes());
                out.extend((bytes.len() as u32).to_le_bytes());
                out.extend(bytes);
            }
            Err(error) => {
                out.extend(1u32.to_le_bytes());
                out.extend((error.len() as u32).to_le_bytes());
                out.extend(error.as_bytes());
            }
        }
        // USDB frames are already a multiple of 4 (u32 header + f32/u32
        // data), but error messages are arbitrary UTF-8; zero-pad so slot
        // boundaries never depend on payload alignment.
        pad_to_4(out);
    }
}

/// Zero-pad to the next 4-byte boundary. Every length prefix in these frames
/// carries the true byte count, so the padding is implicit (`align4(len)`) and
/// a reader can view the body in place with 4-byte-typed views.
fn pad_to_4(out: &mut Vec<u8>) {
    let pad = (4 - out.len() % 4) % 4;
    out.extend(std::iter::repeat_n(0u8, pad));
}

/// The delta's geometry slots: pre-order walk, `has_geometry &&
/// geometry_animated`, deduped (a shared prototype subtree can repeat a
/// path). The pose frame ships the slots in this order and the node table
/// marks which nodes they belong to, so a reader re-derives the walk instead
/// of being handed a second list.
fn animated_geometry_paths(nodes: &[RenderNode]) -> Vec<Arc<str>> {
    fn walk<'a>(nodes: &'a [RenderNode], paths: &mut Vec<Arc<str>>, seen: &mut HashSet<&'a str>) {
        for node in nodes {
            // The seen set borrows the paths, so the list holds the only
            // owned copy: one clone per emitted slot.
            if node.has_geometry && node.geometry_animated && seen.insert(node.path.as_ref()) {
                paths.push(node.path.clone());
            }
            walk(&node.children, paths, seen);
        }
    }
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    walk(nodes, &mut paths, &mut seen);
    paths
}

/// Pose node record flags. The frontend decoder
/// (src/lib/render/poseDecoder.ts) mirrors these.
const POSE_LEAF: u32 = u32::MAX;
const POSE_NO_MATERIAL: u32 = u32::MAX;
const POSE_FLAG_HAS_GEOMETRY: u8 = 1 << 0;
const POSE_FLAG_GEOMETRY_ANIMATED: u8 = 1 << 1;
const POSE_FLAG_INSTANCES: u8 = 1 << 2;
const POSE_FLAG_IS_POINTS: u8 = 1 << 3;
/// The node carries any motion signal. It is not redundant with
/// `geometry_animated`: the pose path gates its whole drawable update — the
/// instance count and matrices included — on it.
const POSE_FLAG_ANIMATED: u8 = 1 << 4;
/// The gprim's computed `doubleSided`, from the same cached facts the JSON
/// manifest reads, so a pose-built node cannot disagree with a manifest one.
const POSE_FLAG_DOUBLE_SIDED: u8 = 1 << 5;

/// Pre-order flatten of the delta tree: a node's children sit directly after
/// it, so `first_child_id` is always `index + 1` when it has any.
fn flatten_pose<'a>(nodes: &'a [RenderNode], flat: &mut Vec<&'a RenderNode>) {
    for node in nodes {
        flat.push(node);
        flatten_pose(&node.children, flat);
    }
}

/// `[u32 path id][u32 first child id][u16 child count][u8 flags][u8 visible]
/// [u32 material id][16 x f32 matrix]`, then, when the node owns instances,
/// `[u32 count][count x 16 f32]`. Matrices go out as f32: display transforms
/// tolerate the precision, and the matrix halves its per-node bytes.
fn write_pose_node(
    out: &mut Vec<u8>,
    node: &RenderNode,
    path_id: u32,
    material_id: u32,
    index: usize,
) -> Result<(), String> {
    let child_count = u16::try_from(node.children.len())
        .map_err(|_| format!("pose node {} has too many children", node.path))?;
    let mut flags = 0u8;
    if node.has_geometry {
        flags |= POSE_FLAG_HAS_GEOMETRY;
    }
    if node.geometry_animated {
        flags |= POSE_FLAG_GEOMETRY_ANIMATED;
    }
    if !node.instances.is_empty() {
        flags |= POSE_FLAG_INSTANCES;
    }
    if node.type_name.as_ref() == "Points" {
        flags |= POSE_FLAG_IS_POINTS;
    }
    if node.animated {
        flags |= POSE_FLAG_ANIMATED;
    }
    if node.double_sided {
        flags |= POSE_FLAG_DOUBLE_SIDED;
    }
    let first_child = if node.children.is_empty() {
        POSE_LEAF
    } else {
        index as u32 + 1
    };
    out.extend(path_id.to_le_bytes());
    out.extend(first_child.to_le_bytes());
    out.extend(child_count.to_le_bytes());
    out.extend([flags, u8::from(node.visible)]);
    out.extend(material_id.to_le_bytes());
    for value in node.transform {
        out.extend((value as f32).to_le_bytes());
    }
    if !node.instances.is_empty() {
        out.extend((node.instances.len() as u32).to_le_bytes());
        for instance in &node.instances {
            for value in instance {
                out.extend((*value as f32).to_le_bytes());
            }
        }
    }
    Ok(())
}

/// One pose frame, cached: the delta walk at `time`, the geometry batch over
/// the deforming paths, and the framing of both. Shared by the `GetAnimatedPose`
/// arm and the idle-gap warmup, so a warm code costs one cache lookup.
#[allow(clippy::too_many_arguments)]
pub(crate) fn pose_frame_bytes(
    stage: &Stage,
    mesh_cache: &mut MeshCache,
    pose_frames: &mut PoseFrameCache,
    resolve_memo: &mut ResolveMemo,
    skel: &mut SkelCache,
    transforms: &mut TransformMemo,
    xform_queries: &mut XformQueries,
    manifest_skeleton: &mut Option<ManifestSkeleton>,
    time: Option<f64>,
) -> Result<Vec<u8>, String> {
    if let Some(frame) = pose_frames.get(time) {
        return Ok(frame.to_vec());
    }
    if manifest_skeleton.is_none() {
        *manifest_skeleton = Some(ManifestSkeleton::build(stage, &mut resolve_memo.mtlx)?);
    }
    let skeleton = manifest_skeleton
        .as_ref()
        .ok_or_else(|| "manifest skeleton build failed".to_string())?;
    transforms.reserve(time, skeleton.facts.len());
    let nodes = {
        let mut ctx = WalkCtx::new(transforms, xform_queries, &mut resolve_memo.mtlx);
        delta_children(
            skeleton,
            &skeleton.root_children,
            time,
            false,
            &mut ctx,
            false,
            false,
        )?
    };
    let paths = animated_geometry_paths(&nodes);
    let slots: Vec<Result<Arc<[u8]>, String>> = paths
        .iter()
        .map(|path| geometry_bytes(stage, mesh_cache, resolve_memo, skel, path, time))
        .collect();
    let frame = frame_pose(&nodes, &slots)?;
    pose_frames.insert(time, Arc::from(frame.as_slice()));
    Ok(frame)
}

/// The merged pose response, one invoke per pose:
/// `[u32 LE path count][per path: u32 LE length + utf8 bytes][4-byte pad]
/// [u32 LE material count][per material: u32 LE length + utf8 bytes][4-byte
/// pad][u32 LE node count][pre-order node records][geometry batch payload]`.
/// Prefixes carry the true byte lengths and the padding is implicit
/// (`align4`), so the batch tail — and every slot inside it — starts 4-byte
/// aligned and the frontend can view it in place. The node table is the
/// delta tree with paths and material bindings deduplicated into their
/// tables, so a playback step ships no JSON and no repeated strings.
/// shortcut: the merged pose batches ALL geometry_animated prims with no slot cap (the old 32-slice batching is gone), upgrade to a capped batch + per-prim fallback when a stage with more than ~32 deforming prims appears.
pub(crate) fn frame_pose(
    nodes: &[RenderNode],
    slots: &[Result<Arc<[u8]>, String>],
) -> Result<Vec<u8>, String> {
    let mut flat = Vec::with_capacity(nodes.len());
    flatten_pose(nodes, &mut flat);
    let mut ids: HashMap<&str, u32> = HashMap::with_capacity(flat.len());
    let mut table: Vec<&str> = Vec::with_capacity(flat.len());
    for node in &flat {
        if !ids.contains_key(node.path.as_ref()) {
            ids.insert(node.path.as_ref(), table.len() as u32);
            table.push(node.path.as_ref());
        }
    }
    // Only the bindings this frame's nodes actually carry reach the table: a
    // delta ships the handful of prims it touches, not the stage's materials.
    let mut binding_ids: HashMap<&str, u32> = HashMap::new();
    let mut bindings: Vec<&str> = Vec::new();
    for node in &flat {
        if let Some(binding) = node.material.as_deref() {
            if !binding_ids.contains_key(binding) {
                binding_ids.insert(binding, bindings.len() as u32);
                bindings.push(binding);
            }
        }
    }
    let table_len: usize = table.iter().map(|path| 4 + path.len()).sum();
    let align4 = |length: usize| (length + 3) & !3;
    let binding_bytes: usize = bindings
        .iter()
        .map(|binding| align4(4 + binding.len()))
        .sum();
    let payload: usize = slots
        .iter()
        .map(|slot| match slot {
            Ok(bytes) => align4(bytes.len()),
            Err(error) => align4(error.len()),
        })
        .sum();
    let mut out = Vec::with_capacity(
        12 + table_len + binding_bytes + flat.len() * 80 + payload + slots.len() * 8,
    );
    out.extend((table.len() as u32).to_le_bytes());
    for path in &table {
        out.extend((path.len() as u32).to_le_bytes());
        out.extend(path.as_bytes());
    }
    pad_to_4(&mut out);
    out.extend((bindings.len() as u32).to_le_bytes());
    for binding in &bindings {
        out.extend((binding.len() as u32).to_le_bytes());
        out.extend(binding.as_bytes());
        pad_to_4(&mut out);
    }
    out.extend((flat.len() as u32).to_le_bytes());
    for (index, node) in flat.iter().enumerate() {
        let material_id = node
            .material
            .as_deref()
            .map_or(POSE_NO_MATERIAL, |binding| binding_ids[binding]);
        write_pose_node(&mut out, node, ids[node.path.as_ref()], material_id, index)?;
    }
    write_batch(&mut out, slots);
    Ok(out)
}

/// A batch pose response: `[u32 LE frame count][frame_count x frame_pose
/// layout]`. Every `frame_pose` ends with its (padded) geometry batch, so each
/// frame is a multiple of 4 bytes long and the next one stays 4-byte aligned.
pub(crate) fn frame_poses(frames: Vec<Vec<u8>>) -> Vec<u8> {
    let frames_len: usize = frames.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity(4 + frames_len);
    out.extend((frames.len() as u32).to_le_bytes());
    for mut frame in frames {
        out.append(&mut frame);
    }
    out
}

#[cfg(test)]
mod pose_frame_tests {
    use super::*;

    fn identity() -> [f64; 16] {
        let mut matrix = [0.0; 16];
        for (index, value) in matrix.iter_mut().enumerate() {
            *value = if index % 5 == 0 { 1.0 } else { 0.0 };
        }
        matrix
    }

    fn node(path: &str, children: Vec<RenderNode>) -> RenderNode {
        RenderNode {
            path: Arc::from(path),
            name: Arc::from(path.rsplit('/').next().unwrap_or_default()),
            type_name: Arc::from("Mesh"),
            has_geometry: true,
            animated: true,
            geometry_animated: false,
            material: None,
            double_sided: false,
            instance_root: None,
            prototype_paths: Vec::new(),
            prototype_instance_counts: Vec::new(),
            instances: Vec::new(),
            transform: identity(),
            visible: true,
            children,
        }
    }

    fn u32_at(bytes: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    }

    fn f32_at(bytes: &[u8], at: usize) -> f32 {
        f32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    }

    // An empty delta still frames a readable header: no paths, no materials,
    // no nodes, then the geometry batch envelope with no slots.
    #[test]
    fn frame_pose_emits_an_empty_table_for_an_empty_delta() {
        let frame = frame_pose(&[], &[]).unwrap();
        let mut expected = vec![0u8; 12];
        expected.extend(BATCH_MAGIC.to_le_bytes());
        expected.extend(BATCH_VERSION.to_le_bytes());
        expected.extend(0u32.to_le_bytes());
        assert_eq!(
            frame, expected,
            "empty path + material tables, zero nodes, empty batch"
        );
    }

    // The node record, field by field, at its documented offsets.
    #[test]
    fn frame_pose_pins_the_node_record_bytes() {
        let mut leaf_node = node("/A/B", Vec::new());
        leaf_node.double_sided = true;
        let mut root = node("/A", vec![leaf_node]);
        root.transform[0] = 0.1; // not exactly representable in f32
        root.visible = false;
        root.geometry_animated = true;
        root.type_name = Arc::from("Points");
        root.material = Some(Arc::from("/Looks/Mat"));
        root.instances = vec![identity()];
        let frame = frame_pose(&[root], &[]).unwrap();

        // Path table: count, then per path a u32 length + utf8.
        let mut at = 0;
        assert_eq!(u32_at(&frame, at), 2, "two unique paths");
        at += 4;
        for path in ["/A", "/A/B"] {
            assert_eq!(u32_at(&frame, at) as usize, path.len());
            at += 4;
            assert_eq!(&frame[at..at + path.len()], path.as_bytes());
            at += path.len();
        }
        at = (at + 3) & !3;

        // Material table: only the distinct bindings the nodes carry, each
        // entry padded to 4 so the node table stays aligned.
        assert_eq!(u32_at(&frame, at), 1, "one distinct binding");
        at += 4;
        assert_eq!(u32_at(&frame, at) as usize, "/Looks/Mat".len());
        assert_eq!(&frame[at + 4..at + 4 + 10], b"/Looks/Mat");
        at = (at + 4 + 10 + 3) & !3;

        assert_eq!(u32_at(&frame, at), 2, "two nodes, pre-order");
        at += 4;

        // Root: path id 0, first child is the next index, one child.
        assert_eq!(u32_at(&frame, at), 0, "root path id");
        assert_eq!(u32_at(&frame, at + 4), 1, "first child id");
        assert_eq!(
            u16::from_le_bytes(frame[at + 8..at + 10].try_into().unwrap()),
            1,
            "child count"
        );
        assert_eq!(
            frame[at + 10],
            POSE_FLAG_HAS_GEOMETRY
                | POSE_FLAG_GEOMETRY_ANIMATED
                | POSE_FLAG_INSTANCES
                | POSE_FLAG_IS_POINTS
                | POSE_FLAG_ANIMATED
        );
        assert_eq!(frame[at + 11], 0, "invisible root");
        assert_eq!(u32_at(&frame, at + 12), 0, "root material id");
        assert_eq!(f32_at(&frame, at + 16), 0.1f32, "matrix element 0 as f32");
        let instances = at + 16 + 64;
        assert_eq!(u32_at(&frame, instances), 1, "one instance matrix");
        assert_eq!(f32_at(&frame, instances + 4), 1.0, "identity element 0");

        // Leaf: path id 1, the leaf sentinel, no children, no material.
        let leaf = instances + 4 + 64;
        assert_eq!(u32_at(&frame, leaf), 1, "leaf path id");
        assert_eq!(u32_at(&frame, leaf + 4), POSE_LEAF, "leaf first child");
        assert_eq!(
            u16::from_le_bytes(frame[leaf + 8..leaf + 10].try_into().unwrap()),
            0,
            "leaf child count"
        );
        assert_eq!(
            frame[leaf + 10],
            POSE_FLAG_HAS_GEOMETRY | POSE_FLAG_ANIMATED | POSE_FLAG_DOUBLE_SIDED,
            "leaf flags: the only double-sided node here"
        );
        assert_eq!(frame[leaf + 11], 1, "visible leaf");
        assert_eq!(u32_at(&frame, leaf + 12), POSE_NO_MATERIAL, "no binding");
        let tail = leaf + 16 + 64;
        assert_eq!(frame.len(), tail + 12, "then the geometry batch envelope");
        assert_eq!(u32_at(&frame, tail), BATCH_MAGIC);
        assert_eq!(u32_at(&frame, tail + 4), BATCH_VERSION);
        assert_eq!(u32_at(&frame, tail + 8), 0, "no geometry slots here");
    }

    // A zero-child root list: as many roots as nodes, none pointing at a child.
    #[test]
    fn frame_pose_marks_every_childless_root_list_entry_as_a_leaf() {
        let roots: Vec<RenderNode> = (0..3)
            .map(|index| node(&format!("/R{index}"), Vec::new()))
            .collect();
        let frame = frame_pose(&roots, &[]).unwrap();
        let table_end = 4 + roots.iter().map(|root| 4 + root.path.len()).sum::<usize>();
        let mut at = (table_end + 3) & !3;
        assert_eq!(u32_at(&frame, at), 0, "no bindings on these roots");
        at += 4;
        assert_eq!(u32_at(&frame, at), 3, "three roots");
        at += 4;
        for index in 0..3 {
            assert_eq!(u32_at(&frame, at), index as u32, "root {index} path id");
            assert_eq!(u32_at(&frame, at + 4), POSE_LEAF, "root {index} is a leaf");
            at += 80;
        }
        assert_eq!(at + 12, frame.len(), "then the geometry batch envelope");
    }

    // Payload budget: a bike pose is ~190 delta nodes with ~30-byte paths, ~31
    // distinct material bindings and no geometry slots. 200 nodes x 80 B +
    // ~200 x 34 B of path table + 31 x ~44 B of material table = ~24 KB. The
    // JSON it replaces measured ~78 KB. (The plan's "16 KB" predates the
    // 16-byte node header + 64-byte matrix arithmetic: 200 nodes alone are
    // 15.2 KB, which leaves no room for paths or bindings.)
    #[test]
    fn frame_pose_keeps_a_realistic_pose_within_the_payload_budget() {
        let children: Vec<RenderNode> = (0..199)
            .map(|index| {
                let mut child = node(
                    &format!("/Hummingbird/Wing_L/Feather.{index:03}"),
                    Vec::new(),
                );
                child.material = Some(format!("/Hummingbird/Looks/Body_{:02}", index % 31).into());
                child
            })
            .collect();
        let root = node("/Hummingbird", children);
        let frame = frame_pose(&[root], &[]).unwrap();
        assert!(
            frame.len() < 28 * 1024,
            "200-node pose frame is {} B, over the ~24 KB budget",
            frame.len()
        );
        println!("200-node pose frame: {} B", frame.len());
    }
}
