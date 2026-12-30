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
