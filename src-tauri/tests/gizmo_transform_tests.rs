mod common;

use common::{details_via_owner, payload, request_redo, request_undo, spawn_stage_owner};
use usdbee_lib::stage::{request_edit_target, request_set_attribute_values, AttributeWrite};
use usdbee_lib::values::ValuePayload;

const SCENE_USDA: &str = r#"#usda 1.0
(
    defaultPrim = "Root"
)

def Xform "Root"
{
    double3 xformOp:translate = (3, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}

def Xform "Plain"
{
}
"#;

fn double3(x: f64, y: f64, z: f64) -> ValuePayload {
    payload("double3", serde_json::json!([x, y, z]))
}

fn order(names: &[&str]) -> ValuePayload {
    payload("token_array", serde_json::json!(names))
}

fn write(name: &str, value: ValuePayload, time: Option<f64>) -> AttributeWrite {
    AttributeWrite {
        name: name.to_string(),
        value,
        time,
    }
}

fn open_scene_temp(dir: &tempfile::TempDir) -> common::TestOwner {
    let path = dir.path().join("scene.usda");
    std::fs::write(&path, SCENE_USDA).expect("write temp usda");
    let state = spawn_stage_owner();
    state.open(&path);
    state
}

fn local_transform(state: &common::TestOwner, path: &str, time: Option<f64>) -> [f64; 16] {
    details_via_owner(state, path, time)
        .local_transform
        .unwrap_or_else(|| panic!("{} should compose a local transform", path))
}

fn local_translation(state: &common::TestOwner, path: &str, time: Option<f64>) -> [f64; 3] {
    let matrix = local_transform(state, path, time);
    [matrix[12], matrix[13], matrix[14]]
}

#[test]
fn clear_override_removes_session_transform_and_reveals_weaker_value() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_scene_temp(&dir);
    assert!(
        request_edit_target(&state.sender())
            .expect("edit target")
            .is_session,
        "edits land on the session layer"
    );

    assert_eq!(local_translation(&state, "/Root", None), [3.0, 0.0, 0.0]);

    request_set_attribute_values(
        &state.sender(),
        "/Root",
        &[write("xformOp:translate", double3(9.0, 0.0, 0.0), None)],
        &[],
    )
    .expect("session translate authors");
    assert_eq!(local_translation(&state, "/Root", None), [9.0, 0.0, 0.0]);

    request_set_attribute_values(
        &state.sender(),
        "/Root",
        &[],
        &["xformOp:translate".to_string(), "xformOpOrder".to_string()],
    )
    .expect("clearing the session transform succeeds");
    assert_eq!(
        local_translation(&state, "/Root", None),
        [3.0, 0.0, 0.0],
        "the base default is revealed, not zero"
    );

    assert!(request_undo(&state).expect("undo succeeds"));
    assert_eq!(
        local_translation(&state, "/Root", None),
        [9.0, 0.0, 0.0],
        "one undo reverts the whole clear"
    );

    assert!(request_redo(&state).expect("redo succeeds"));
    assert_eq!(local_translation(&state, "/Root", None), [3.0, 0.0, 0.0]);
}

#[test]
fn clear_and_set_same_attribute_refused_and_empty_batch_refused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_scene_temp(&dir);
    let before = local_transform(&state, "/Root", None);

    let err = request_set_attribute_values(
        &state.sender(),
        "/Root",
        &[write("xformOp:translate", double3(5.0, 0.0, 0.0), None)],
        &["xformOp:translate".to_string()],
    )
    .expect_err("overlap must refuse");
    assert!(err.contains("xformOp:translate"), "got: {err}");
    assert!(err.contains("cleared"), "got: {err}");

    let err = request_set_attribute_values(&state.sender(), "/Root", &[], &[])
        .expect_err("empty batch must refuse");
    assert!(
        err.contains("no attribute writes or clears given"),
        "got: {err}"
    );

    let err = request_set_attribute_values(
        &state.sender(),
        "/Root",
        &[],
        &[
            "xformOp:translate".to_string(),
            "xformOp:translate".to_string(),
        ],
    )
    .expect_err("duplicate clear names must refuse");
    assert!(err.contains("duplicate attribute"), "got: {err}");

    let err = request_set_attribute_values(&state.sender(), "/Root", &[], &[String::new()])
        .expect_err("empty clear name must refuse");
    assert!(err.contains("empty attribute name"), "got: {err}");

    assert_eq!(local_transform(&state, "/Root", None), before);
    let undo = common::undo_state(&state);
    assert!(!undo.can_undo, "refused batches author nothing");
    assert!(!undo.can_redo);
}

#[test]
fn non_transform_clear_on_instance_root_is_refused() {
    let state = spawn_stage_owner();
    state.open(&common::fixture("instanced.usda"));
    let before = local_transform(&state, "/Scene/WheelA", None);

    let err = request_set_attribute_values(
        &state.sender(),
        "/Scene/WheelA",
        &[write("xformOp:translate", double3(5.0, 6.0, 7.0), None)],
        &["visibility".to_string()],
    )
    .expect_err("non-transform clear on an instance root must refuse");
    assert!(
        err.contains("edits on instances affect all instances"),
        "got: {err}"
    );
    assert_eq!(local_transform(&state, "/Scene/WheelA", None), before);

    request_set_attribute_values(
        &state.sender(),
        "/Scene/WheelA",
        &[write("xformOp:translate", double3(5.0, 6.0, 7.0), None)],
        &[],
    )
    .expect("transform write on an instance root succeeds");
    request_set_attribute_values(
        &state.sender(),
        "/Scene/WheelA",
        &[],
        &["xformOp:translate".to_string()],
    )
    .expect("transform-only clear on an instance root succeeds");
}

#[test]
fn two_times_one_attribute_single_batch_roundtrip_and_undo() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_scene_temp(&dir);
    assert_eq!(local_translation(&state, "/Root", None), [3.0, 0.0, 0.0]);
    assert_eq!(
        local_translation(&state, "/Root", Some(10.0)),
        [3.0, 0.0, 0.0]
    );

    request_set_attribute_values(
        &state.sender(),
        "/Root",
        &[
            write("xformOp:translate", double3(1.0, 2.0, 3.0), None),
            write("xformOp:translate", double3(4.0, 5.0, 6.0), Some(10.0)),
            write("xformOpOrder", order(&["xformOp:translate"]), None),
        ],
        &[],
    )
    .expect("multi-time batch authors");

    assert_eq!(local_translation(&state, "/Root", None), [1.0, 2.0, 3.0]);
    assert_eq!(
        local_translation(&state, "/Root", Some(10.0)),
        [4.0, 5.0, 6.0]
    );

    assert!(request_undo(&state).expect("undo succeeds"));
    assert_eq!(local_translation(&state, "/Root", None), [3.0, 0.0, 0.0]);
    assert_eq!(
        local_translation(&state, "/Root", Some(10.0)),
        [3.0, 0.0, 0.0],
        "one undo reverts the default and the sample together"
    );

    assert!(request_redo(&state).expect("redo succeeds"));
    assert_eq!(local_translation(&state, "/Root", None), [1.0, 2.0, 3.0]);
    assert_eq!(
        local_translation(&state, "/Root", Some(10.0)),
        [4.0, 5.0, 6.0]
    );
}

#[test]
fn clear_session_only_op_returns_identity() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_scene_temp(&dir);
    const IDENTITY: [f64; 16] = [
        1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
    ];
    assert_eq!(local_transform(&state, "/Plain", None), IDENTITY);

    request_set_attribute_values(
        &state.sender(),
        "/Plain",
        &[
            write("xformOp:scale", double3(2.0, 2.0, 2.0), None),
            write("xformOpOrder", order(&["xformOp:scale"]), None),
        ],
        &[],
    )
    .expect("session scale authors");
    let scaled = local_transform(&state, "/Plain", None);
    assert_eq!((scaled[0], scaled[5], scaled[10]), (2.0, 2.0, 2.0));

    request_set_attribute_values(
        &state.sender(),
        "/Plain",
        &[],
        &["xformOp:scale".to_string(), "xformOpOrder".to_string()],
    )
    .expect("clearing session-only ops succeeds");
    assert_eq!(local_transform(&state, "/Plain", None), IDENTITY);

    assert!(request_undo(&state).expect("undo succeeds"));
    let restored = local_transform(&state, "/Plain", None);
    assert_eq!((restored[0], restored[5], restored[10]), (2.0, 2.0, 2.0));
}

const ARC_SUB_USDA: &str = r#"#usda 1.0
(
    defaultPrim = "SubRoot"
)

def Xform "SubRoot"
{
    def Xform "Child"
    {
        double3 xformOp:translate = (0, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
}
"#;

const ARC_MAIN_USDA: &str = r#"#usda 1.0
(
    defaultPrim = "RootRef"
)

def Xform "Root"
{
}

def Xform "RootRef" (
    prepend references = @./sub.usda@
)
{
}

def Xform "Plain"
{
    double3 xformOp:translate = (1, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
"#;

fn open_arc_scene(dir: &tempfile::TempDir) -> common::TestOwner {
    std::fs::write(dir.path().join("sub.usda"), ARC_SUB_USDA).expect("write sub.usda");
    let main = dir.path().join("main.usda");
    std::fs::write(&main, ARC_MAIN_USDA).expect("write main.usda");
    let state = spawn_stage_owner();
    state.open(&main);
    state
}

fn sub_layer_identifier(state: &common::TestOwner) -> String {
    usdbee_lib::stage::request_list_stage_layers(&state.sender())
        .expect("stage layers")
        .into_iter()
        .find(|layer| layer.identifier.contains("sub.usda"))
        .expect("sub.usda layer present")
        .identifier
}

#[test]
fn external_edit_target_maps_write_into_source_arc_path_and_restores_target() {
    use usdbee_lib::stage::{
        request_export_layer_text, request_list_dirty_layers, request_set_attribute_value,
        request_set_edit_target, request_undo_state,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_arc_scene(&dir);
    assert_eq!(
        local_translation(&state, "/RootRef/Child", None),
        [0.0, 0.0, 0.0]
    );
    assert_eq!(local_translation(&state, "/Plain", None), [1.0, 0.0, 0.0]);
    assert!(
        request_edit_target(&state.sender())
            .expect("edit target")
            .is_session,
        "fresh stage targets the session layer"
    );
    let sub_id = sub_layer_identifier(&state);
    request_set_edit_target(&state.sender(), Some(&sub_id))
        .expect("switch to the referenced layer");
    assert_eq!(
        request_edit_target(&state.sender())
            .expect("edit target")
            .layer_identifier,
        sub_id
    );
    let before_text = request_export_layer_text(&state.sender(), &sub_id).expect("sub text");

    request_set_attribute_values(
        &state.sender(),
        "/RootRef/Child",
        &[write("xformOp:translate", double3(7.0, 8.0, 9.0), None)],
        &[],
    )
    .expect("arc write maps into sub.usda");

    assert_eq!(
        local_translation(&state, "/RootRef/Child", None),
        [7.0, 8.0, 9.0]
    );
    let after_text = request_export_layer_text(&state.sender(), &sub_id).expect("sub text");
    assert_ne!(after_text, before_text, "sub.usda gained the authored spec");
    assert!(
        !after_text.contains("RootRef"),
        "no /RootRef orphan spec lands in sub.usda:\n{}",
        after_text
    );
    assert!(after_text.contains("SubRoot"), "spec at SubRoot path");
    assert_eq!(
        request_edit_target(&state.sender())
            .expect("edit target")
            .layer_identifier,
        sub_id,
        "edit target restored after the mapped write"
    );
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    assert_eq!(dirty.len(), 1, "only sub.usda is dirty: {:?}", dirty);
    assert_eq!(dirty[0].identifier, sub_id);

    request_set_attribute_value(
        &state.sender(),
        "/RootRef/Child",
        "xformOp:translate",
        &double3(1.0, 2.0, 3.0),
        Some(12.0),
    )
    .expect("sampled write maps into sub.usda");
    assert_eq!(
        local_translation(&state, "/RootRef/Child", Some(12.0)),
        [1.0, 2.0, 3.0]
    );
    let sampled_text = request_export_layer_text(&state.sender(), &sub_id).expect("sub text");
    assert!(
        !sampled_text.contains("RootRef"),
        "still no orphan spec in sub.usda:\n{}",
        sampled_text
    );
    assert_eq!(
        request_edit_target(&state.sender())
            .expect("edit target")
            .layer_identifier,
        sub_id,
        "edit target restored after the sampled write"
    );
    assert!(
        request_undo_state(&state.sender())
            .expect("undo state")
            .can_undo
    );

    assert!(request_undo(&state).expect("undo the sample write"));
    assert_eq!(
        local_translation(&state, "/RootRef/Child", Some(12.0)),
        [7.0, 8.0, 9.0],
        "one undo reverts the sample so it falls back to the default"
    );
    assert!(request_undo(&state).expect("undo the default write"));
    assert_eq!(
        local_translation(&state, "/RootRef/Child", None),
        [0.0, 0.0, 0.0]
    );
    assert_eq!(
        local_translation(&state, "/RootRef/Child", Some(12.0)),
        [0.0, 0.0, 0.0]
    );
    assert!(
        !request_undo(&state).expect("undo stack empty"),
        "only the two mapped writes booked undo entries"
    );
}

#[test]
fn external_edit_target_without_arc_refuses_without_dirtying() {
    use usdbee_lib::stage::{
        request_export_layer_text, request_list_dirty_layers, request_set_attribute_value,
        request_set_edit_target, request_undo_state,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_arc_scene(&dir);
    let sub_id = sub_layer_identifier(&state);
    request_set_edit_target(&state.sender(), Some(&sub_id))
        .expect("switch to the referenced layer");
    let layers =
        usdbee_lib::stage::request_list_stage_layers(&state.sender()).expect("stage layers");
    let root_id = layers
        .iter()
        .find(|layer| !layer.is_session && !layer.identifier.contains("sub.usda"))
        .expect("root layer")
        .identifier
        .clone();
    let before_sub = request_export_layer_text(&state.sender(), &sub_id).expect("sub text");
    let before_root = request_export_layer_text(&state.sender(), &root_id).expect("root text");
    assert!(
        request_list_dirty_layers(&state.sender())
            .expect("dirty layers")
            .is_empty(),
        "fresh stage has no dirty layers"
    );
    let before_undo = request_undo_state(&state.sender()).expect("undo state");
    assert!(!before_undo.can_undo && !before_undo.can_redo);

    let err = request_set_attribute_values(
        &state.sender(),
        "/Plain",
        &[write("xformOp:translate", double3(5.0, 0.0, 0.0), None)],
        &[],
    )
    .expect_err("a target layer that does not source the prim must refuse");
    assert!(err.contains("does not source prim"), "got: {err}");
    assert!(err.contains("/Plain"), "got: {err}");

    let err = request_set_attribute_value(
        &state.sender(),
        "/Plain",
        "xformOp:translate",
        &double3(6.0, 0.0, 0.0),
        None,
    )
    .expect_err("single writes refuse the same way");
    assert!(err.contains("does not source prim"), "got: {err}");
    assert!(err.contains("/Plain"), "got: {err}");

    assert_eq!(
        request_export_layer_text(&state.sender(), &sub_id).expect("sub text"),
        before_sub,
        "refused write leaves sub.usda untouched"
    );
    assert_eq!(
        request_export_layer_text(&state.sender(), &root_id).expect("root text"),
        before_root,
        "refused write leaves the root layer untouched"
    );
    assert_eq!(
        request_list_dirty_layers(&state.sender())
            .expect("dirty layers")
            .len(),
        0,
        "no layer became dirty"
    );
    let after_undo = request_undo_state(&state.sender()).expect("undo state");
    assert!(!after_undo.can_undo && !after_undo.can_redo);
    assert!(
        !request_undo(&state).expect("undo"),
        "no undo entry was booked"
    );
    assert_eq!(local_translation(&state, "/Plain", None), [1.0, 0.0, 0.0]);
    assert_eq!(
        request_edit_target(&state.sender())
            .expect("edit target")
            .layer_identifier,
        sub_id,
        "edit target unchanged after refusal"
    );
}

const PAIR_USDA: &str = r#"#usda 1.0
(
    defaultPrim = "A"
)

def Xform "A"
{
    double3 xformOp:translate = (0, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}

def Xform "B"
{
    double3 xformOp:translate = (10, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
"#;

fn open_pair_temp(dir: &tempfile::TempDir) -> common::TestOwner {
    let path = dir.path().join("pair.usda");
    std::fs::write(&path, PAIR_USDA).expect("write pair usda");
    let state = spawn_stage_owner();
    state.open(&path);
    state
}

#[test]
fn multi_prim_batch_applies_all_prims_with_one_undo_and_redo() {
    use usdbee_lib::stage::{
        request_list_dirty_layers, request_set_attribute_values_batch, request_undo_state,
        PrimAttributeWrites,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_pair_temp(&dir);
    assert_eq!(local_translation(&state, "/A", None), [0.0, 0.0, 0.0]);
    assert_eq!(local_translation(&state, "/B", None), [10.0, 0.0, 0.0]);
    let before = request_undo_state(&state.sender()).expect("undo state");
    assert!(!before.can_undo && !before.can_redo);

    request_set_attribute_values_batch(
        &state.sender(),
        &[
            PrimAttributeWrites {
                path: "/A".into(),
                writes: vec![write("xformOp:translate", double3(1.0, 2.0, 3.0), None)],
                clear_names: vec![],
            },
            PrimAttributeWrites {
                path: "/B".into(),
                writes: vec![write("xformOp:translate", double3(4.0, 5.0, 6.0), None)],
                clear_names: vec![],
            },
        ],
    )
    .expect("batch authors both prims");

    assert_eq!(local_translation(&state, "/A", None), [1.0, 2.0, 3.0]);
    assert_eq!(local_translation(&state, "/B", None), [4.0, 5.0, 6.0]);
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    assert_eq!(
        dirty.len(),
        1,
        "one mutation dirties only the edit target: {:?}",
        dirty
    );

    assert!(
        request_undo(&state).expect("undo succeeds"),
        "one undo entry"
    );
    assert_eq!(local_translation(&state, "/A", None), [0.0, 0.0, 0.0]);
    assert_eq!(local_translation(&state, "/B", None), [10.0, 0.0, 0.0]);
    assert!(
        !request_undo(&state).expect("undo stack exhausted"),
        "the batch was ONE entry"
    );

    assert!(request_redo(&state).expect("redo succeeds"));
    assert_eq!(local_translation(&state, "/A", None), [1.0, 2.0, 3.0]);
    assert_eq!(local_translation(&state, "/B", None), [4.0, 5.0, 6.0]);
}

#[test]
fn multi_prim_batch_is_all_or_nothing_on_invalid_second_item() {
    use usdbee_lib::stage::{
        request_list_dirty_layers, request_set_attribute_values_batch, request_undo_state,
        PrimAttributeWrites,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_pair_temp(&dir);
    let before = request_undo_state(&state.sender()).expect("undo state");

    let err = request_set_attribute_values_batch(
        &state.sender(),
        &[
            PrimAttributeWrites {
                path: "/A".into(),
                writes: vec![write("xformOp:translate", double3(9.0, 9.0, 9.0), None)],
                clear_names: vec![],
            },
            PrimAttributeWrites {
                path: "/DoesNotExist".into(),
                writes: vec![write("xformOp:translate", double3(1.0, 1.0, 1.0), None)],
                clear_names: vec![],
            },
        ],
    )
    .expect_err("a missing prim refuses the whole batch");
    assert!(err.contains("/DoesNotExist"), "got: {err}");
    assert_eq!(local_translation(&state, "/A", None), [0.0, 0.0, 0.0]);
    assert_eq!(local_translation(&state, "/B", None), [10.0, 0.0, 0.0]);

    let err = request_set_attribute_values_batch(
        &state.sender(),
        &[
            PrimAttributeWrites {
                path: "/A".into(),
                writes: vec![write("xformOp:translate", double3(9.0, 9.0, 9.0), None)],
                clear_names: vec![],
            },
            PrimAttributeWrites {
                path: "/B".into(),
                writes: vec![],
                clear_names: vec![],
            },
        ],
    )
    .expect_err("an empty item refuses the whole batch");
    assert!(
        err.contains("no attribute writes or clears given"),
        "got: {err}"
    );
    assert_eq!(local_translation(&state, "/A", None), [0.0, 0.0, 0.0]);
    assert!(
        request_list_dirty_layers(&state.sender())
            .expect("dirty layers")
            .is_empty(),
        "refused batches dirty no layer"
    );
    let after = request_undo_state(&state.sender()).expect("undo state");
    assert_eq!(after.can_undo, before.can_undo);
    assert_eq!(after.can_redo, before.can_redo);
}

#[test]
fn multi_prim_batch_refuses_non_local_edit_target() {
    use usdbee_lib::stage::{
        request_export_layer_text, request_set_attribute_values_batch, request_set_edit_target,
        PrimAttributeWrites,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let state = open_arc_scene(&dir);
    let sub_id = sub_layer_identifier(&state);
    request_set_edit_target(&state.sender(), Some(&sub_id)).expect("switch to sub.usda");
    let before_sub = request_export_layer_text(&state.sender(), &sub_id).expect("sub text");

    let err = request_set_attribute_values_batch(
        &state.sender(),
        &[
            PrimAttributeWrites {
                path: "/RootRef/Child".into(),
                writes: vec![write("xformOp:translate", double3(2.0, 3.0, 4.0), None)],
                clear_names: vec![],
            },
            PrimAttributeWrites {
                path: "/Plain".into(),
                writes: vec![write("xformOp:translate", double3(5.0, 6.0, 7.0), None)],
                clear_names: vec![],
            },
        ],
    )
    .expect_err("non-local batch target must refuse");
    assert!(err.contains("local edit target"), "got: {err}");
    assert_eq!(
        local_translation(&state, "/RootRef/Child", None),
        [0.0, 0.0, 0.0]
    );
    assert_eq!(local_translation(&state, "/Plain", None), [1.0, 0.0, 0.0]);
    assert_eq!(
        request_export_layer_text(&state.sender(), &sub_id).expect("sub text"),
        before_sub,
        "refused batch leaves sub.usda untouched"
    );
}
