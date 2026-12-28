use std::fs;
use std::path::{Path, PathBuf};

mod common;

use common::spawn_stage_owner;
use usdbee_lib::parser::{scan_dependencies, DependencyScan};
use usdbee_lib::stage::request_material_data;

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
}

#[test]
fn scan_finds_referenced_asset() {
    let scan = scan_dependencies(&fixture("scene_with_ref.usda")).unwrap();

    assert_eq!(scan.root, fixture("scene_with_ref.usda"));
    assert_eq!(scan.entries.len(), 1, "entries: {:?}", scan.entries);
    let dep = &scan.entries[0];
    assert_eq!(dep.key, "asset.usda");
    assert!(dep.node.resolved, "asset.usda sits next to the scene");
    assert!(dep.node.size_bytes.is_some());
    assert!(dep.node.error_msg.is_none());
    assert!(!scan.degraded, "a supported layer scans in full");
}

#[test]
fn shader_source_asset_is_a_dependency_but_not_a_broken_ref() {
    // An MDL shader library is a dependency USD records and usdbee cannot
    // read: it belongs in the scan, but as unsupported, not as a missing
    // file. A red Broken Ref here turns every Isaac export into a load error.
    let scan = scan_dependencies(&fixture("mdl_shader.usda")).unwrap();

    let dep = scan
        .entries
        .iter()
        .find(|e| e.key == "OmniPBR.mdl")
        .unwrap_or_else(|| panic!("MDL source asset must be listed: {:?}", scan.entries));
    assert!(!dep.node.resolved);
    assert!(
        dep.node.error_msg.is_none(),
        "a shader library is unsupported, not broken: {:?}",
        dep.node
    );
}

#[test]
fn scan_of_self_contained_scene_returns_just_the_root() {
    let scan = scan_dependencies(&fixture("basic.usda")).unwrap();

    assert!(scan.root.ends_with("basic.usda"));
    assert!(
        scan.entries.is_empty(),
        "basic.usda names no other asset, got: {:?}",
        scan.entries
    );
}

#[test]
fn missing_reference_is_reported_without_panicking() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("scene_with_ref.usda");
    fs::copy(fixture("scene_with_ref.usda"), &root).unwrap();

    // No panic, no Err: a missing layer is a reportable, recoverable
    // outcome (Review Focus), not a load failure.
    let scan = scan_dependencies(&root).unwrap();

    let dep = scan
        .entries
        .iter()
        .find(|e| e.key == "asset.usda")
        .expect("missing layer must be reported in the scan");
    assert!(!dep.node.resolved);
    assert!(dep.node.error_msg.is_some());
    assert!(dep.node.size_bytes.is_none());
}

#[test]
fn scan_follows_payload_arcs() {
    let scan = scan_dependencies(&fixture("payload.usda")).unwrap();

    assert!(
        scan.entries
            .iter()
            .any(|e| e.key == "asset.usda" && e.node.resolved),
        "payload arcs are dependencies too, got: {:?}",
        scan.entries
    );
}

#[test]
fn stage_scan_matches_the_standalone_scan() {
    // The owner computes the scan against the layers its open already
    // parsed, so it must report exactly what the standalone scan (which
    // opens its own stage) reports for the same file — text, binary and
    // packaged alike.
    let dir = tempfile::tempdir().unwrap();
    let source = fixture("scene_with_ref.usda");
    let layer = openusd::sdf::Layer::open(source.to_str().unwrap()).expect("fixture layer opens");
    fs::copy(fixture("asset.usda"), dir.path().join("asset.usda")).unwrap();
    let owner = spawn_stage_owner();

    /// The scan in its comparable form: (key, every node field) per entry, sorted.
    fn serialized_entries(scan: &DependencyScan) -> Vec<(String, String)> {
        let mut entries: Vec<(String, String)> = scan
            .entries
            .iter()
            .map(|entry| {
                (
                    entry.key.clone(),
                    serde_json::to_string(&entry.node).expect("dependency node serializes"),
                )
            })
            .collect();
        entries.sort();
        entries
    }

    for extension in ["usdc", "usdz"] {
        let path = dir.path().join(format!("scene_with_ref.{}", extension));
        layer
            .export(path.to_str().unwrap())
            .expect("generated stage is written");

        let standalone = scan_dependencies(&path).unwrap();
        let info = owner.open(&path);
        let through_owner = owner
            .state
            .get_dependencies(info.stage_id)
            .expect("an open stage must report its dependencies");
        owner
            .state
            .close_stage(info.stage_id)
            .expect("the stage closes cleanly");

        assert!(
            !through_owner.entries.is_empty(),
            "{}: the fixture must reach a dependency for this comparison to mean anything",
            extension
        );
        assert_eq!(
            serialized_entries(&through_owner),
            serialized_entries(&standalone),
            "{} scan differs from the standalone scan",
            extension
        );
        assert_eq!(through_owner.root, standalone.root);
    }
}

#[test]
fn scan_includes_mtlx_and_its_textures() {
    // usdbee reads MaterialX itself, so a MaterialX layer and the images it
    // names are dependencies even though openusd cannot open the layer.
    let scan = scan_dependencies(&fixture("mtlx/with_texture.usda"))
        .expect("a MaterialX layer must not fail the scan");

    let keys: Vec<&str> = scan.entries.iter().map(|e| e.key.as_str()).collect();
    assert!(
        keys.contains(&"with_texture.mtlx"),
        "the MaterialX document is a dependency: {:?}",
        scan.entries
    );
    assert!(
        keys.contains(&"tex/a.jpg"),
        "the image the document names is a dependency too: {:?}",
        scan.entries
    );
}

#[test]
fn missing_mtlx_document_is_reported_unresolved() {
    // The walk stops at the MDL library, so the scan reads the MaterialX
    // document from the stage itself. A document that is not on disk must not
    // report as present, and it must not carry an error either.
    let dir = tempfile::tempdir().unwrap();
    fs::copy(fixture("mtlx/shader.mdl"), dir.path().join("shader.mdl")).unwrap();
    fs::write(dir.path().join("sub.usda"), "#usda 1.0\n").unwrap();
    let root = dir.path().join("scene.usda");
    fs::write(
        &root,
        "#usda 1.0\n(\n    subLayers = [@./sub.usda@]\n)\ndef \"W\"\n{\n    def Scope \"A_Mdl\" (\n        prepend references = @./shader.mdl@</M>\n    )\n    {\n    }\n    def Scope \"B_Mtlx\" (\n        prepend references = @./gone.mtlx@</MaterialX/Materials>\n    )\n    {\n    }\n}\n",
    )
    .unwrap();

    let scan =
        scan_dependencies(&root).expect("a missing MaterialX document must not fail the scan");
    assert!(scan.degraded, "the walk could not reach every layer");
    let entry = scan
        .entries
        .iter()
        .find(|entry| entry.key.ends_with("gone.mtlx"))
        .unwrap_or_else(|| panic!("the document is a dependency: {:?}", scan.entries));

    assert!(
        !entry.node.resolved,
        "a document that is not on disk is not resolved: {:?}",
        entry.node
    );
    assert!(entry.node.size_bytes.is_none());
    assert!(
        entry.node.error_msg.is_none(),
        "a MaterialX document is unsupported, not broken: {:?}",
        entry.node
    );
}

#[test]
fn scan_reports_every_materialx_document() {
    // The walk stops at the first layer it cannot open, so the documents it
    // never reached must come from the stage itself.
    let scan = scan_dependencies(&fixture("mtlx/two_documents.usda"))
        .expect("MaterialX layers must not fail the scan");

    let keys: Vec<&str> = scan.entries.iter().map(|e| e.key.as_str()).collect();
    for key in ["with_texture.mtlx", "tex/a.jpg", "second.mtlx", "tex/b.jpg"] {
        assert!(
            keys.contains(&key),
            "{key} is a dependency: {:?}",
            scan.entries
        );
    }
    assert_eq!(
        keys.iter().filter(|key| key.ends_with(".mtlx")).count(),
        2,
        "each document once, though one arc is authored twice: {:?}",
        scan.entries
    );
}

#[test]
fn scan_reports_materialx_when_a_different_format_aborts() {
    // The MDL arc is authored first, so it is the one the walk stops at. The
    // MaterialX document and its image are still scene dependencies.
    let scan = scan_dependencies(&fixture("mtlx/mixed_shader_formats.usda"))
        .expect("an unreadable layer format must not fail the scan");

    assert!(scan.degraded, "the walk could not reach every layer");
    let keys: Vec<&str> = scan.entries.iter().map(|e| e.key.as_str()).collect();
    assert!(
        keys.contains(&"with_texture.mtlx"),
        "the MaterialX document is a dependency: {:?}",
        scan.entries
    );
    assert!(
        keys.contains(&"tex/a.jpg"),
        "the image the document names is a dependency too: {:?}",
        scan.entries
    );
    assert!(
        !keys.contains(&"shader.mdl"),
        "an MDL library is not a MaterialX document: {:?}",
        scan.entries
    );
}

#[test]
fn unsupported_layer_format_degrades_the_scan() {
    // F1: a scene whose composition tolerates an unreadable layer format
    // (MaterialX here) must open with a degraded scan, not a failed one.
    let scan = scan_dependencies(&fixture("mtlx_scene.usda"))
        .expect("an unsupported layer format must not fail the scan");

    assert!(scan.degraded, "the scan could not reach every layer");
    // The layer itself is unreadable to openusd, not to usdbee: it belongs in
    // the scan, together with the images it names.
    assert!(
        scan.entries
            .iter()
            .any(|e| e.key == "material_openpbr.mtlx"),
        "the MaterialX layer is a dependency: {:?}",
        scan.entries
    );
    // Accepted loss (R1): the degraded scan stops at the layer stack, so the
    // healthy root layer's own asset is missing too. This pins the limitation
    // so a future asset walk has to change it on purpose.
    assert!(
        !scan.entries.iter().any(|e| e.key.ends_with(".png")),
        "checker.png belongs to the healthy root layer and is not rediscovered: {:?}",
        scan.entries
    );
    for entry in &scan.entries {
        assert!(entry.node.resolved, "{}: {:?}", entry.key, entry.node);
        assert!(
            entry.node.error_msg.is_none(),
            "{}: {:?}",
            entry.key,
            entry.node
        );
    }
}

#[test]
fn degraded_scan_reports_the_layer_stack_and_materialx() {
    // R1: the degraded scan answers with the stage's layer stack, plus the
    // MaterialX document the walk could not open. Assets of healthy layers
    // stay undiscovered.
    let dir = tempfile::tempdir().unwrap();
    fs::copy(
        fixture("material_openpbr.mtlx"),
        dir.path().join("material_openpbr.mtlx"),
    )
    .unwrap();
    fs::write(dir.path().join("sub.usda"), "#usda 1.0\n").unwrap();
    let root = dir.path().join("scene.usda");
    fs::write(
        &root,
        "#usda 1.0\n(\n    subLayers = [@./sub.usda@]\n)\ndef \"W\"\n{\n    def Scope \"M\" (\n        prepend references = @./material_openpbr.mtlx@</MaterialX/Materials>\n    )\n    {\n    }\n}\n",
    )
    .unwrap();

    let scan = scan_dependencies(&root).expect("the scene opens with a degraded scan");

    assert!(scan.degraded);
    let keys: Vec<&str> = scan.entries.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(
        keys,
        vec!["sub.usda", "material_openpbr.mtlx"],
        "the layer stack, then the MaterialX layer the walk could not read"
    );
    assert!(scan.entries[0].node.resolved);
    assert!(scan.entries[0].node.error_msg.is_none());
    assert!(scan.entries[1].node.resolved);
    assert!(scan.entries[1].node.error_msg.is_none());

    // The owner path must agree with the standalone scan on this same scene,
    // not only on the single-layer fixture (whose entry loops prove nothing).
    let owner = spawn_stage_owner();
    let info = owner.open(&root);
    let through_owner = owner
        .state
        .get_dependencies(info.stage_id)
        .expect("an open stage must still report its dependencies");
    let owner_keys: Vec<&str> = through_owner
        .entries
        .iter()
        .map(|e| e.key.as_str())
        .collect();
    assert!(through_owner.degraded, "the owner scan degrades too");
    assert_eq!(
        owner_keys, keys,
        "the owner scan reports a different layer stack"
    );
    assert_eq!(through_owner.root, scan.root);
    owner
        .state
        .close_stage(info.stage_id)
        .expect("the stage closes cleanly");
}

#[test]
fn owner_scan_of_mtlx_scene_is_degraded() {
    // The open path: the owner's scan must answer too, so the load survives.
    let owner = spawn_stage_owner();
    let info = owner.open(&fixture("mtlx_scene.usda"));
    // A MaterialX document has no registered layer format, but the frontend
    // resolver reads it: its format error is dropped, not reported as a
    // composition failure (the approximation notice carries what it could not
    // map). The scan below still reports the document and its textures.
    assert!(
        !info
            .composition_errors
            .iter()
            .any(|e| e.contains("material_openpbr.mtlx")),
        "a MaterialX document is not a composition failure: {:?}",
        info.composition_errors
    );
    let scan = owner
        .state
        .get_dependencies(info.stage_id)
        .expect("an open stage must still report its dependencies");

    assert!(scan.degraded);
    // The session layer lives in the app cache and is bookkeeping, not a
    // scene dependency: every entry stays inside the scene's directory.
    let fixture_dir = fixture("mtlx_scene.usda");
    let fixture_dir = fixture_dir.parent().unwrap();
    for entry in &scan.entries {
        assert!(
            Path::new(&entry.node.path).starts_with(fixture_dir),
            "{} is not a scene dependency: {:?}",
            entry.key,
            entry.node
        );
        assert!(
            entry.node.error_msg.is_none(),
            "{}: {:?}",
            entry.key,
            entry.node
        );
    }
    assert!(
        scan.entries
            .iter()
            .any(|e| e.key == "material_openpbr.mtlx"),
        "entries: {:?}",
        scan.entries
    );
    owner
        .state
        .close_stage(info.stage_id)
        .expect("the stage closes cleanly");
}

#[test]
fn unsupported_arc_that_is_not_materialx_keeps_the_degraded_scan() {
    // Only MaterialX is read by usdbee itself: another format openusd cannot
    // read still stops the walk at the layer stack, without an entry.
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("shader.mdl"), "mdl 1.0;\n").unwrap();
    let root = dir.path().join("scene.usda");
    fs::write(
        &root,
        "#usda 1.0\ndef \"W\" (\n    prepend references = @./shader.mdl@</M>\n)\n{\n}\n",
    )
    .unwrap();

    let scan =
        scan_dependencies(&root).expect("an unsupported layer format must not fail the scan");

    assert!(scan.degraded, "the walk still stops at the layer stack");
    assert!(
        scan.entries.is_empty(),
        "no entry for a format usdbee cannot read: {:?}",
        scan.entries
    );
}

#[test]
fn udim_pattern_expands_into_tiles() {
    // openusd 0.9 expands a <UDIM> pattern by probing tiles, so the walk
    // reaches every texture instead of degrading at the layer stack.
    let scan = scan_dependencies(&fixture("udim_scene.usda"))
        .expect("a UDIM scene must not fail the scan");

    assert!(!scan.degraded, "entries: {:?}", scan.entries);
    for tile in ["tex.1001.png", "tex.1002.png", "checker.png"] {
        let entry = scan
            .entries
            .iter()
            .find(|e| e.key.contains(tile))
            .unwrap_or_else(|| panic!("{tile} is missing from {:?}", scan.entries));
        assert!(entry.node.error_msg.is_none(), "{tile}: {:?}", entry.node);
    }
    // A pattern whose tiles are all absent stays one resolved-but-missing
    // entry: the miss is reported, it does not degrade the whole scan.
    let absent = scan
        .entries
        .iter()
        .find(|e| e.key.contains("absent"))
        .unwrap_or_else(|| panic!("the absent pattern is missing from {:?}", scan.entries));
    assert!(absent.node.error_msg.is_some(), "{:?}", absent.node);
}

#[test]
fn owner_opens_udim_scene_and_keeps_its_materials() {
    // The open path: a scene authoring a UDIM pattern must open in the app and
    // stay usable, not only scan.
    let owner = spawn_stage_owner();
    let info = owner.open(&fixture("udim_scene.usda"));

    let scan = owner
        .state
        .get_dependencies(info.stage_id)
        .expect("an open stage must still report its dependencies");
    assert!(!scan.degraded, "entries: {:?}", scan.entries);
    for entry in &scan.entries {
        // Only the all-absent pattern reports a miss; every real file resolves.
        let is_absent_pattern = entry.key.contains("absent");
        assert_eq!(
            entry.node.error_msg.is_none(),
            !is_absent_pattern,
            "{}: {:?}",
            entry.key,
            entry.node
        );
    }

    // The control material's plain texture still resolves: the stage opened
    // with its shading intact, only the asset map is short.
    let material = request_material_data(&owner.sender(), "/World/ControlPlane")
        .expect("the control material resolves");
    let texture = material
        .surface
        .expect("the control material binds a UsdPreviewSurface")
        .textures
        .remove(0);
    assert!(
        texture.file_path.ends_with("checker.png"),
        "the control texture resolves: {}",
        texture.file_path
    );

    owner
        .state
        .close_stage(info.stage_id)
        .expect("the stage closes cleanly");
}

#[test]
fn a_scan_error_that_is_not_an_unsupported_format_stays_fatal() {
    let err = match scan_dependencies(Path::new("no/such/scene.usda")) {
        Ok(_) => panic!("a root that cannot be read must fail the scan"),
        Err(e) => e,
    };
    assert!(
        err.contains("Failed to resolve"),
        "unexpected error shape: {}",
        err
    );
}

#[test]
fn every_fixture_scans_without_error() {
    // The fixtures are the shared corpus for Phases 1-3; this pins that
    // each parses and scans cleanly as authored.
    for name in [
        "basic.usda",
        "asset.usda",
        "scene_with_ref.usda",
        "variants.usda",
        "instanced.usda",
        "animated.usda",
        "payload.usda",
        "xforms.usda",
        "mesh_primvars.usda",
        "material_scene.usda",
        "mtlx_scene.usda",
    ] {
        let scan = scan_dependencies(&fixture(name))
            .unwrap_or_else(|e| panic!("{} failed to scan: {}", name, e));
        assert!(scan.root.ends_with(name));
    }
}

#[test]
fn disappeared_layer_reports_unresolved_after_the_open() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("scene.usda");
    let sub = dir.path().join("sub.usda");
    fs::write(
        &root,
        "#usda 1.0\n(\n subLayers = [@./sub.usda@]\n)\ndef \"W\"\n{\n}\n",
    )
    .unwrap();
    fs::write(&sub, "#usda 1.0\n").unwrap();

    let owner = spawn_stage_owner();
    let info = owner.open(&root);
    fs::remove_file(&sub).unwrap();

    let scan = owner
        .state
        .get_dependencies(info.stage_id)
        .expect("an open stage must report its dependencies");
    let entry = scan
        .entries
        .iter()
        .find(|e| e.key == "sub.usda")
        .unwrap_or_else(|| panic!("sub.usda must be listed: {:?}", scan.entries));
    assert!(
        !entry.node.resolved,
        "a missing layer must not claim to resolve: {:?}",
        entry.node
    );
    assert!(
        entry.node.error_msg.is_some(),
        "the miss must carry an error: {:?}",
        entry.node
    );
    assert!(
        entry.node.size_bytes.is_none(),
        "no size for a missing file: {:?}",
        entry.node
    );

    owner
        .state
        .close_stage(info.stage_id)
        .expect("the stage closes cleanly");
}
