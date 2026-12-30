mod common;

use usdbee_lib::stage::{
    request_export_layer_text, request_list_dirty_layers, request_save_layers,
    request_set_edit_target, LayerSaveRequest,
};

use common::{
    attribute, details_via_owner, edit_target, fixture, open_path_via_owner, open_via_owner,
    owner_with_events, payload, request_set_value, request_undo, undo_state,
};

#[test]
fn edit_target_defaults_to_session_and_switches_to_root() {
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &fixture("basic.usda"));

    // The default target is the session layer (set at open time).
    let target = edit_target(&state);
    assert!(target.is_session);
    assert!(!target.is_usdz_stage);
    assert!(target.layer_identifier.contains("session"));

    // A session edit dirties the session layer only.
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("session edit should succeed");

    // Switch to the root layer and edit there.
    request_set_edit_target(&state.sender(), Some(&info.root_layer))
        .expect("switching to the root layer should succeed");
    let target = edit_target(&state);
    assert!(!target.is_session);
    assert_eq!(target.layer_identifier, info.root_layer);

    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(3.5)),
        None,
    )
    .expect("root edit should succeed");

    // Both layers are dirty now, each listed with its own identity.
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    assert_eq!(
        dirty.len(),
        2,
        "session and root are both dirty: {:?}",
        dirty
    );
    let session = dirty.iter().find(|l| l.is_session).expect("session entry");
    let root = dirty.iter().find(|l| !l.is_session).expect("root entry");
    assert_eq!(root.identifier, info.root_layer);
    assert_eq!(
        root.original_path.as_deref(),
        Some(info.root_layer.as_str())
    );
    assert!(session.identifier.contains("session"));
}

#[test]
fn set_edit_target_rejects_unknown_layers_and_missing_session() {
    let (state, _events) = owner_with_events();
    open_via_owner(&state, "basic.usda");

    let error = request_set_edit_target(&state.sender(), Some("/nope/missing.usda"))
        .expect_err("an unknown layer must be rejected");
    assert!(error.contains("missing.usda"), "got: {}", error);

    // None means the session layer, which exists here: it must succeed.
    request_set_edit_target(&state.sender(), None).expect("None selects the session layer");
}

#[test]
fn failed_open_preserves_dirty_and_undo_state_for_the_current_stage() {
    let (state, _events) = owner_with_events();
    open_via_owner(&state, "basic.usda");
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("edit should succeed");
    assert_eq!(
        request_list_dirty_layers(&state.sender())
            .expect("dirty layers")
            .len(),
        1
    );
    assert!(undo_state(&state).can_undo);

    let missing = fixture("does-not-exist.usda");
    state.try_open(&missing).expect_err("open must fail");
    // The failed open removed the entry it created: only the edited stage
    // remains in the map.
    assert_eq!(
        state.state.list_stages().expect("stage list").len(),
        1,
        "the failed open leaves no map entry"
    );

    assert_eq!(
        request_list_dirty_layers(&state.sender())
            .expect("dirty layers after failed open")
            .len(),
        1,
        "the old stage's unsaved edit stays visible"
    );
    assert!(
        undo_state(&state).can_undo,
        "the old stage's undo journal stays coherent"
    );
    assert!(request_undo(&state).expect("undo still works after failed open"));
    assert_eq!(
        attribute(&details_via_owner(&state, "/World/Ball", None), "radius")
            .value
            .data,
        serde_json::json!(1.0)
    );
    assert!(request_list_dirty_layers(&state.sender())
        .expect("dirty layers after undo")
        .is_empty());
}

#[test]
fn save_layers_writes_the_authored_opinion_and_clears_the_layer() {
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &fixture("basic.usda"));

    // A session edit first: the session layer must stay dirty and its file
    // untouched after the root layer below is saved.
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(1.5)),
        None,
    )
    .expect("session edit should succeed");

    request_set_edit_target(&state.sender(), Some(&info.root_layer)).expect("switch to root");
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("root edit should succeed");

    let dir = tempfile::tempdir().expect("temp dir");
    let saved = dir.path().join("saved.usda");
    request_save_layers(
        &state.sender(),
        &[LayerSaveRequest {
            identifier: info.root_layer.clone(),
            path: saved.to_string_lossy().to_string(),
        }],
    )
    .expect("saving the root layer should succeed");

    // The file on disk contains the authored opinion...
    let text = std::fs::read_to_string(&saved).expect("saved file reads");
    assert!(
        text.contains("radius = 2.5"),
        "authored opinion in:\n{}",
        text
    );

    // ...the session layer file is untouched, and the root layer is clean.
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    assert!(
        dirty.iter().all(|l| l.is_session),
        "only the session layer stays dirty: {:?}",
        dirty
    );
    let session = dirty.iter().find(|l| l.is_session).expect("session entry");
    let session_text = std::fs::read_to_string(
        session
            .original_path
            .as_deref()
            .expect("the session layer is a real file"),
    )
    .expect("session file reads");
    assert!(
        !session_text.contains("radius"),
        "the session layer file must stay untouched"
    );
}

#[test]
fn save_layers_rejects_session_over_existing_layer_paths() {
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &fixture("basic.usda"));

    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("session edit should succeed");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    let session = dirty.iter().find(|l| l.is_session).expect("session entry");

    // Same-as-root path: refused (it would overwrite the root layer file).
    let error = request_save_layers(
        &state.sender(),
        &[LayerSaveRequest {
            identifier: session.identifier.clone(),
            path: info.root_layer.clone(),
        }],
    )
    .expect_err("saving the session layer over the root file must fail");
    assert!(error.contains("session"), "got: {}", error);
    assert!(
        error.contains("basic.usda"),
        "the error names the colliding file: {}",
        error
    );

    // The session layer's own temp path is equally refused.
    let own = session.original_path.clone().expect("session file path");
    let error = request_save_layers(
        &state.sender(),
        &[LayerSaveRequest {
            identifier: session.identifier.clone(),
            path: own,
        }],
    )
    .expect_err("saving the session layer over its own file must fail");
    assert!(error.contains("session"), "got: {}", error);

    // A new usda path is the only allowed spelling.
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("session-snapshot.usda");
    request_save_layers(
        &state.sender(),
        &[LayerSaveRequest {
            identifier: session.identifier.clone(),
            path: path.to_string_lossy().to_string(),
        }],
    )
    .expect("saving the session layer to a new usda path should succeed");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    assert!(
        dirty.is_empty(),
        "the session layer is clean after save: {:?}",
        dirty
    );
}

#[test]
fn save_layers_rejects_session_over_referenced_and_payload_layers() {
    for root_name in ["scene_with_ref.usda", "payload.usda"] {
        let (state, _events) = owner_with_events();
        let dir = tempfile::tempdir().expect("temp dir");
        let root = dir.path().join(root_name);
        let asset = dir.path().join("asset.usda");
        std::fs::copy(fixture(root_name), &root).expect("copy root fixture");
        std::fs::copy(fixture("asset.usda"), &asset).expect("copy referenced fixture");
        open_path_via_owner(&state, &root);
        let prim = if root_name == "scene_with_ref.usda" {
            "/Scene/Car/Wheel"
        } else {
            "/Scene/Heavy/Wheel"
        };
        request_set_value(
            &state,
            prim,
            "radius",
            payload("double", serde_json::json!(2.0)),
            None,
        )
        .expect("session edit should succeed");
        let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
        let session = dirty
            .iter()
            .find(|layer| layer.is_session)
            .expect("session layer");
        let before = std::fs::read(&asset).expect("referenced layer bytes");

        let error = request_save_layers(
            &state.sender(),
            &[LayerSaveRequest {
                identifier: session.identifier.clone(),
                path: asset.to_string_lossy().to_string(),
            }],
        )
        .expect_err("a composed referenced/payload layer must be protected");

        assert!(error.contains("asset.usda"), "got: {error}");
        assert_eq!(
            std::fs::read(&asset).expect("referenced layer re-read"),
            before
        );
    }
}

#[test]
fn save_layers_rejects_normalized_aliases_of_composed_layers() {
    let (state, _events) = owner_with_events();
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path().join("basic.usda");
    std::fs::copy(fixture("basic.usda"), &root).expect("copy root fixture");
    std::fs::create_dir(dir.path().join("nested")).expect("alias directory");
    open_path_via_owner(&state, &root);
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("session edit should succeed");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    let session = dirty
        .iter()
        .find(|layer| layer.is_session)
        .expect("session layer");
    let alias = dir.path().join("nested").join("..").join("basic.usda");
    let before = std::fs::read(&root).expect("root bytes");

    let error = request_save_layers(
        &state.sender(),
        &[LayerSaveRequest {
            identifier: session.identifier.clone(),
            path: alias.to_string_lossy().to_string(),
        }],
    )
    .expect_err("dot-dot aliases must not bypass source protection");

    assert!(error.contains("basic.usda"), "got: {error}");
    assert_eq!(std::fs::read(&root).expect("root re-read"), before);
}

#[cfg(unix)]
#[test]
fn save_layers_rejects_symlink_aliases_of_composed_layers() {
    let (state, _events) = owner_with_events();
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path().join("basic.usda");
    let alias = dir.path().join("alias.usda");
    std::fs::copy(fixture("basic.usda"), &root).expect("copy root fixture");
    std::os::unix::fs::symlink(&root, &alias).expect("symlink");
    open_path_via_owner(&state, &root);
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("session edit should succeed");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    let session = dirty
        .iter()
        .find(|layer| layer.is_session)
        .expect("session layer");
    let before = std::fs::read(&root).expect("root bytes");

    request_save_layers(
        &state.sender(),
        &[LayerSaveRequest {
            identifier: session.identifier.clone(),
            path: alias.to_string_lossy().to_string(),
        }],
    )
    .expect_err("symlink aliases must not bypass source protection");

    assert_eq!(std::fs::read(&root).expect("root re-read"), before);
}

#[test]
fn save_layers_rejects_duplicate_destinations_before_writing() {
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &fixture("basic.usda"));
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(1.5)),
        None,
    )
    .expect("session edit should succeed");
    request_set_edit_target(&state.sender(), Some(&info.root_layer)).expect("switch to root");
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("root edit should succeed");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    let session = dirty
        .iter()
        .find(|layer| layer.is_session)
        .expect("session layer");
    let dir = tempfile::tempdir().expect("temp dir");
    let destination = dir.path().join("shared.usda");

    let error = request_save_layers(
        &state.sender(),
        &[
            LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: destination.to_string_lossy().to_string(),
            },
            LayerSaveRequest {
                identifier: session.identifier.clone(),
                path: destination.to_string_lossy().to_string(),
            },
        ],
    )
    .expect_err("two layers must not overwrite one destination");

    assert!(error.contains("destination"), "got: {error}");
    assert!(!destination.exists(), "validation runs before any write");
    assert_eq!(
        request_list_dirty_layers(&state.sender())
            .expect("dirty layers")
            .len(),
        2
    );
}

#[test]
fn save_layers_enforces_the_extension_whitelist() {
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &fixture("basic.usda"));

    request_set_edit_target(&state.sender(), Some(&info.root_layer)).expect("switch to root");
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("root edit should succeed");

    let error = request_save_layers(
        &state.sender(),
        &[LayerSaveRequest {
            identifier: info.root_layer.clone(),
            path: "/tmp/sneaky.exe".to_string(),
        }],
    )
    .expect_err("exe must be refused");
    assert!(
        error.contains(".usda"),
        "the error lists the whitelist: {}",
        error
    );
    assert!(error.contains("exe"), "got: {}", error);

    // usdc and usd stay writable (whitelist members).
    let dir = tempfile::tempdir().expect("temp dir");
    for name in ["out.usdc", "out.usd"] {
        request_save_layers(
            &state.sender(),
            &[LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: dir.path().join(name).to_string_lossy().to_string(),
            }],
        )
        .unwrap_or_else(|e| panic!("{} should be writable: {}", name, e));
    }
}

#[test]
fn sublayer_dirties_and_lists_independently() {
    let (state, _events) = owner_with_events();
    open_via_owner(&state, "sublayer_root.usda");

    let sub_identifier = fixture("sublayer_sub.usda");
    let sub_identifier = sub_identifier.to_string_lossy().to_string();
    request_set_edit_target(&state.sender(), Some(&sub_identifier))
        .expect("switching to the sublayer should succeed");

    request_set_value(
        &state,
        "/Scene/Sub",
        "radius",
        payload("double", serde_json::json!(1.5)),
        None,
    )
    .expect("sublayer edit should succeed");

    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    assert_eq!(dirty.len(), 1, "only the sublayer is dirty: {:?}", dirty);
    assert!(!dirty[0].is_session);
    assert_eq!(dirty[0].identifier, sub_identifier);

    // The composed value reads back through the sublayer opinion.
    let details = details_via_owner(&state, "/Scene/Sub", None);
    let radius = attribute(&details, "radius");
    assert_eq!(radius.value.data, serde_json::json!(1.5));
}

#[test]
fn save_layers_is_all_or_nothing_when_a_later_request_is_invalid() {
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &fixture("basic.usda"));

    // Two dirty layers: session and root.
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(1.5)),
        None,
    )
    .expect("session edit should succeed");
    request_set_edit_target(&state.sender(), Some(&info.root_layer)).expect("switch to root");
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("root edit should succeed");
    let dirty_before = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    assert_eq!(dirty_before.len(), 2, "both layers start dirty");

    // First request is valid, second fails validation: nothing may be
    // written and the dirty state must stay untouched.
    let dir = tempfile::tempdir().expect("temp dir");
    let first = dir.path().join("first.usda");
    let error = request_save_layers(
        &state.sender(),
        &[
            LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: first.to_string_lossy().to_string(),
            },
            LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: "/tmp/sneaky.exe".to_string(),
            },
        ],
    )
    .expect_err("the invalid second request must fail the whole batch");
    assert!(error.contains("exe"), "got: {}", error);
    assert!(
        !first.exists(),
        "the valid first request must not be written"
    );
    let dirty_after = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    let ids = |layers: &[usdbee_lib::stage::LayerInfo]| {
        layers
            .iter()
            .map(|l| l.identifier.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&dirty_before),
        ids(&dirty_after),
        "the dirty state is unchanged after the refused batch"
    );

    // The same batch with the bad request fixed saves both layers.
    let second = dir.path().join("second.usda");
    let session_id = dirty_before
        .iter()
        .find(|l| l.is_session)
        .expect("session entry")
        .identifier
        .clone();
    request_save_layers(
        &state.sender(),
        &[
            LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: first.to_string_lossy().to_string(),
            },
            LayerSaveRequest {
                identifier: session_id,
                path: second.to_string_lossy().to_string(),
            },
        ],
    )
    .expect("a fully valid batch saves everything");
    assert!(first.exists() && second.exists(), "both files are written");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers list");
    assert!(dirty.is_empty(), "both layers are clean: {:?}", dirty);
}

#[test]
fn save_layers_reports_partial_failure_and_marks_landed_layers_clean() {
    let (state, _events) = owner_with_events();
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path().join("basic.usda");
    std::fs::copy(fixture("basic.usda"), &root).expect("copy root fixture");
    let info = open_path_via_owner(&state, &root);

    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(1.5)),
        None,
    )
    .expect("session edit should succeed");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    let session = dirty
        .iter()
        .find(|layer| layer.is_session)
        .expect("session layer")
        .identifier
        .clone();
    request_set_edit_target(&state.sender(), Some(&info.root_layer)).expect("switch to root");
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("root edit should succeed");
    let expected_root = request_export_layer_text(&state.sender(), &info.root_layer)
        .expect("root layer text exports");

    // The session's destination exists as an empty directory, so validation
    // passes but the export cannot replace it.
    let blocker = dir.path().join("blocker.usda");
    std::fs::create_dir(&blocker).expect("blocker directory");

    let error = request_save_layers(
        &state.sender(),
        &[
            LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: info.root_layer.clone(),
            },
            LayerSaveRequest {
                identifier: session.clone(),
                path: blocker.to_string_lossy().to_string(),
            },
        ],
    )
    .expect_err("saving over a directory must fail");
    assert!(error.contains("blocker.usda"), "got: {error}");
    assert!(error.contains(&session), "got: {error}");

    let root_text = std::fs::read_to_string(&info.root_layer).expect("root file reads");
    assert_eq!(
        root_text, expected_root,
        "the root file on disk matches the layer content"
    );
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    assert!(
        !dirty
            .iter()
            .any(|layer| layer.identifier == info.root_layer),
        "the landed root layer is clean: {:?}",
        dirty
    );
    assert!(
        dirty.iter().any(|layer| layer.identifier == session),
        "the failed session layer stays dirty: {:?}",
        dirty
    );
}

#[test]
fn save_layers_marks_all_layers_clean_on_full_success() {
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &fixture("basic.usda"));

    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(1.5)),
        None,
    )
    .expect("session edit should succeed");
    request_set_edit_target(&state.sender(), Some(&info.root_layer)).expect("switch to root");
    request_set_value(
        &state,
        "/World/Ball",
        "radius",
        payload("float", serde_json::json!(2.5)),
        None,
    )
    .expect("root edit should succeed");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    let session = dirty
        .iter()
        .find(|layer| layer.is_session)
        .expect("session layer")
        .identifier
        .clone();

    let dir = tempfile::tempdir().expect("temp dir");
    request_save_layers(
        &state.sender(),
        &[
            LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: dir.path().join("root.usda").to_string_lossy().to_string(),
            },
            LayerSaveRequest {
                identifier: session,
                path: dir
                    .path()
                    .join("session.usda")
                    .to_string_lossy()
                    .to_string(),
            },
        ],
    )
    .expect("a valid batch saves every layer");
    let dirty = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    assert!(dirty.is_empty(), "all layers are clean: {:?}", dirty);
}

/// Spike (openusd 0.9 upgrade, spec item 8): what the crate's own
/// `Layer::is_dirty` reports for the states the owner's dirty ledger tracks.
/// 0.9 answers `unsaved || !overlay.is_empty()`, and `unsaved` is only set by
/// a commit and cleared by a save (`sdf/layer.rs` 449, 1566, 674), so the
/// flag cannot see an undo that lands back on the saved content, and a
/// session layer saved through `export` (which never clears `unsaved`) stays
/// dirty forever.
#[test]
fn crate_dirty_flag_against_the_ledger_states() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("dirty_states.usda");
    std::fs::copy(fixture("basic.usda"), &path).expect("fixture copies");
    let mut layer =
        openusd::sdf::Layer::open(path.to_str().expect("UTF-8 path")).expect("layer opens");
    let radius = openusd::sdf::Path::new("/World/Ball.radius").expect("path parses");
    // An undo/redo is another commit at the layer level: these writes stand in
    // for the ReplayStage diffs the owner's journal replays.
    let author = |layer: &mut openusd::sdf::Layer, value: f32| {
        layer
            .edit(|edit| {
                edit.data_mut()
                    .set_field(&radius, "default", openusd::vt::Value::Float(value));
                Ok(())
            })
            .expect("the edit commits");
    };

    let mut observed = vec![("freshly opened", layer.is_dirty())];
    author(&mut layer, 2.5);
    observed.push(("edited (committed)", layer.is_dirty()));
    layer.save().expect("the layer saves");
    observed.push(("edited then saved", layer.is_dirty()));
    author(&mut layer, 3.5);
    observed.push(("edited again after the save", layer.is_dirty()));
    author(&mut layer, 2.5);
    observed.push(("undone, back at the saved content", layer.is_dirty()));
    author(&mut layer, 1.0);
    observed.push(("undone past the save point", layer.is_dirty()));

    for (state, dirty) in &observed {
        eprintln!("spike item 8: {} -> is_dirty={}", state, dirty);
    }
    assert!(!observed[0].1, "a freshly opened layer is not dirty");
    assert!(observed[1].1, "a committed edit dirties the layer");
    assert!(!observed[2].1, "a save clears the dirty flag");
    assert!(observed[3].1, "an edit after the save dirties it again");
    assert!(
        observed[4].1,
        "the crate keeps reporting dirty for an undo back to the saved \
         content: `unsaved` is sticky until the next save, which is the one \
         state the owner's applied/saved ledger still gets right"
    );
    assert!(
        observed[5].1,
        "an undo past the save point is dirty on both sides"
    );

    // A session layer has no file to save: the owner writes it with `export`,
    // which leaves `unsaved` set, so the crate reports it dirty for good.
    let mut session = openusd::sdf::Layer::new_anonymous("usdbee-spike-session");
    session
        .edit(|edit| {
            edit.data_mut().set_field(
                &openusd::sdf::Path::abs_root(),
                "defaultPrim",
                openusd::vt::Value::Token("World".into()),
            );
            Ok(())
        })
        .expect("the session edit commits");
    let saved_as = dir.path().join("session_snapshot.usda");
    session
        .export(saved_as.to_str().expect("UTF-8 path"))
        .expect("the session layer exports");
    eprintln!(
        "spike item 8: session layer after export -> is_dirty={}",
        session.is_dirty()
    );
    assert!(
        session.is_dirty(),
        "export is not a save: the crate cannot clean a session layer"
    );
}

struct RestoreWritable(std::path::PathBuf);

impl Drop for RestoreWritable {
    fn drop(&mut self) {
        if let Ok(meta) = std::fs::metadata(&self.0) {
            let mut perms = meta.permissions();
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(&self.0, perms);
        }
    }
}

#[test]
fn read_only_layer_save_batch_writes_nothing() {
    use usdbee_lib::stage::request_list_stage_layers;

    let dir = tempfile::tempdir().expect("temp dir");
    let root_path = dir.path().join("sublayer_root.usda");
    let sub_path = dir.path().join("sublayer_sub.usda");
    std::fs::copy(fixture("sublayer_root.usda"), &root_path).expect("copy root fixture");
    std::fs::copy(fixture("sublayer_sub.usda"), &sub_path).expect("copy sub fixture");
    let (state, _events) = owner_with_events();
    let info = open_path_via_owner(&state, &root_path);

    let layers = request_list_stage_layers(&state.sender()).expect("stage layers");
    let sub_id = layers
        .iter()
        .find(|layer| !layer.is_session && layer.identifier.contains("sublayer_sub.usda"))
        .expect("sublayer entry")
        .identifier
        .clone();

    request_set_edit_target(&state.sender(), Some(&info.root_layer)).expect("switch to root");
    request_set_value(
        &state,
        "/Scene",
        "radius",
        payload("double", serde_json::json!(1.25)),
        None,
    )
    .expect("root edit should succeed");
    request_set_edit_target(&state.sender(), Some(&sub_id)).expect("switch to sublayer");
    request_set_value(
        &state,
        "/Scene/Sub",
        "radius",
        payload("double", serde_json::json!(2.5)),
        None,
    )
    .expect("sublayer edit should succeed");

    let dirty_before = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    let dirty_ids = |layers: &[usdbee_lib::stage::LayerInfo]| {
        layers
            .iter()
            .map(|layer| layer.identifier.clone())
            .collect::<Vec<_>>()
    };
    let before_ids = dirty_ids(&dirty_before);
    assert!(
        before_ids.contains(&info.root_layer),
        "root layer is dirty: {:?}",
        before_ids
    );
    assert!(
        before_ids.contains(&sub_id),
        "sublayer is dirty: {:?}",
        before_ids
    );

    let before_root = std::fs::read(&root_path).expect("root bytes");
    let before_sub = std::fs::read(&sub_path).expect("sub bytes");
    let mut perms = std::fs::metadata(&sub_path)
        .expect("sub metadata")
        .permissions();
    perms.set_readonly(true);
    std::fs::set_permissions(&sub_path, perms).expect("mark sub read-only");
    let _restore = RestoreWritable(sub_path.clone());

    let error = request_save_layers(
        &state.sender(),
        &[
            LayerSaveRequest {
                identifier: info.root_layer.clone(),
                path: root_path.to_string_lossy().to_string(),
            },
            LayerSaveRequest {
                identifier: sub_id.clone(),
                path: sub_path.to_string_lossy().to_string(),
            },
        ],
    )
    .expect_err("a batch touching a read-only layer must refuse");
    assert!(error.to_lowercase().contains("read-only"), "got: {error}");
    assert!(
        error.contains("cannot save read-only layer file"),
        "got: {error}"
    );

    assert_eq!(
        std::fs::read(&root_path).expect("root re-read"),
        before_root,
        "the first file must stay byte-identical"
    );
    assert_eq!(
        std::fs::read(&sub_path).expect("sub re-read"),
        before_sub,
        "the read-only file stays byte-identical"
    );
    let dirty_after = request_list_dirty_layers(&state.sender()).expect("dirty layers");
    assert_eq!(
        dirty_ids(&dirty_after),
        before_ids,
        "both layers stay dirty"
    );
    assert_eq!(
        attribute(&details_via_owner(&state, "/Scene/Sub", None), "radius")
            .value
            .data,
        serde_json::json!(2.5),
        "in-memory stage value unchanged"
    );
}
