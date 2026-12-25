// Task 1, usd-audio: audio prim detection, schema fallbacks, file path
// resolution, world transform composition and the owner-thread IPC path.

use std::path::PathBuf;

mod common;

use common::spawn_stage_owner;
use usdbee_lib::audio::serialize_audio_sources;
use usdbee_lib::stage::{
    open_stage, request_audio_sources, request_stage_details, request_stage_tree, AudioSourceInfo,
    PrimNode,
};

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("audio_sources.usda")
}

fn sources() -> Vec<AudioSourceInfo> {
    let (stage, info) = open_stage(&fixture()).expect("stage should open");
    assert!(
        info.composition_errors.is_empty(),
        "composition errors: {:?}",
        info.composition_errors
    );
    serialize_audio_sources(&stage).expect("audio sources should serialize")
}

fn find<'a>(sources: &'a [AudioSourceInfo], path: &str) -> &'a AudioSourceInfo {
    sources
        .iter()
        .find(|source| source.path.as_ref() == path)
        .unwrap_or_else(|| panic!("expected audio source {path}"))
}

fn path_names(sources: &[AudioSourceInfo]) -> Vec<&str> {
    let mut paths: Vec<&str> = sources.iter().map(|source| source.path.as_ref()).collect();
    paths.sort_unstable();
    paths
}

#[test]
fn detects_only_confirmed_audio_prims() {
    let sources = sources();
    assert_eq!(sources.len(), 7, "7 confirmed prims expected");

    assert_eq!(
        path_names(&sources),
        vec![
            "/World/Speaker/BadMode",
            "/World/Speaker/Full",
            "/World/Speaker/Legacy",
            "/World/Speaker/LegacyPlain",
            "/World/Speaker/Minimal",
            "/World/Speaker/MissingFile",
            "/World/Speaker/Vendor",
        ],
        "Trap (non-audio extension) and NoFile (no filePath) must be absent"
    );

    assert_eq!(
        find(&sources, "/World/Speaker/Full").type_name.as_ref(),
        "SpatialAudio"
    );
    assert_eq!(
        find(&sources, "/World/Speaker/Legacy").type_name.as_ref(),
        "CharacterAudioSource"
    );
    assert_eq!(
        find(&sources, "/World/Speaker/LegacyPlain")
            .type_name
            .as_ref(),
        "AudioSource"
    );
    assert_eq!(
        find(&sources, "/World/Speaker/Vendor").type_name.as_ref(),
        "FancySoundSource"
    );
    assert_eq!(find(&sources, "/World/Speaker/Full").name.as_ref(), "Full");
}

#[test]
fn full_attributes_and_world_transform() {
    let sources = sources();
    let full = find(&sources, "/World/Speaker/Full");

    let file_path = full.file_path.as_deref().expect("tone.wav resolves");
    assert!(
        file_path.ends_with("tone.wav"),
        "unexpected file path {file_path}"
    );
    assert!(PathBuf::from(file_path).is_absolute());
    assert_eq!(full.gain, 0.5);
    assert_eq!(full.aural_mode, "nonSpatial");
    assert_eq!(full.playback_mode, "loopFromStartToEnd");
    assert_eq!(full.start_time, 240.0);
    assert_eq!(full.end_time, 960.0);
    assert_eq!(full.media_offset, 3.0);

    // Row-vector 4x4: the Speaker translate (2, 5, -2) lands in the last row.
    assert_eq!(full.transform[12], 2.0);
    assert_eq!(full.transform[13], 5.0);
    assert_eq!(full.transform[14], -2.0);
}

#[test]
fn schema_fallbacks_and_unknown_tokens() {
    let sources = sources();

    let minimal = find(&sources, "/World/Speaker/Minimal");
    assert_eq!(minimal.gain, 1.0);
    assert_eq!(minimal.aural_mode, "spatial");
    assert_eq!(minimal.playback_mode, "onceFromStart");
    assert_eq!(minimal.start_time, 0.0);
    assert_eq!(minimal.end_time, 0.0);
    assert_eq!(minimal.media_offset, 0.0);

    let legacy = find(&sources, "/World/Speaker/Legacy");
    assert_eq!(legacy.gain, 1.0);
    assert_eq!(legacy.aural_mode, "spatial");
    assert_eq!(legacy.playback_mode, "onceFromStart");
    assert_eq!(legacy.start_time, 0.0);
    assert_eq!(legacy.end_time, 0.0);
    assert_eq!(legacy.media_offset, 0.0);

    let legacy_plain = find(&sources, "/World/Speaker/LegacyPlain");
    assert_eq!(legacy_plain.gain, 2.0);
    assert_eq!(legacy_plain.aural_mode, "spatial");
    assert_eq!(legacy_plain.playback_mode, "onceFromStart");

    let vendor = find(&sources, "/World/Speaker/Vendor");
    assert_eq!(vendor.gain, 1.0);
    assert_eq!(vendor.aural_mode, "spatial");
    assert_eq!(vendor.playback_mode, "onceFromStart");

    let bad_mode = find(&sources, "/World/Speaker/BadMode");
    assert_eq!(bad_mode.aural_mode, "spatial");
    assert_eq!(bad_mode.playback_mode, "onceFromStart");
}

#[test]
fn missing_file_resolves_to_none() {
    let sources = sources();
    let missing = find(&sources, "/World/Speaker/MissingFile");
    assert_eq!(missing.file_path, None);
    assert_eq!(missing.gain, 1.0);
}

#[test]
fn owner_thread_serves_the_same_sources() {
    let owner = spawn_stage_owner();
    owner.open(&fixture());
    let served = request_audio_sources(&owner.sender()).expect("audio sources should reply");

    let direct = sources();
    assert_eq!(served.len(), direct.len());
    assert_eq!(path_names(&served), path_names(&direct));
    for source in &served {
        let expected = find(&direct, &source.path);
        assert_eq!(source.type_name, expected.type_name);
        assert_eq!(source.file_path, expected.file_path);
        assert_eq!(source.transform, expected.transform);
    }
}

fn tree_node<'a>(nodes: &'a [PrimNode], path: &str) -> Option<&'a PrimNode> {
    for node in nodes {
        if node.path == path {
            return Some(node);
        }
        if let Some(found) = tree_node(&node.children, path) {
            return Some(found);
        }
    }
    None
}

#[test]
fn inspector_tree_and_details_include_audio_prims() {
    let owner = spawn_stage_owner();
    owner.open(&fixture());

    let tree = request_stage_tree(&owner.sender()).expect("tree should serialize");
    let full = tree_node(&tree, "/World/Speaker/Full")
        .expect("/World/Speaker/Full should appear in the stage tree");
    assert_eq!(full.type_name, "SpatialAudio");
    assert!(
        tree_node(&tree, "/World/Speaker/Legacy").is_some(),
        "legacy audio prim should appear in the stage tree"
    );

    let details = request_stage_details(&owner.sender(), "/World/Speaker/Full", None)
        .expect("audio prim details should serialize");
    assert_eq!(details.type_name, "SpatialAudio");
    let attr = |name: &str| {
        details
            .attributes
            .iter()
            .find(|a| a.name == name)
            .unwrap_or_else(|| panic!("expected attribute {name} in {:?}", details.attributes))
    };
    let file_path = attr("filePath");
    assert_eq!(file_path.value.r#type, "assetpath");
    assert!(
        file_path
            .value
            .data
            .as_str()
            .unwrap_or_default()
            .ends_with("tone.wav"),
        "unexpected filePath {:?}",
        file_path.value.data
    );
    assert_eq!(attr("gain").value.data, serde_json::json!(0.5));
    assert_eq!(
        attr("auralMode").value.data,
        serde_json::json!("nonSpatial")
    );
    assert_eq!(
        attr("playbackMode").value.data,
        serde_json::json!("loopFromStartToEnd")
    );
    assert_eq!(attr("startTime").value.data, serde_json::json!(240.0));
    assert_eq!(attr("endTime").value.data, serde_json::json!(960.0));
    assert_eq!(attr("mediaOffset").value.data, serde_json::json!(3.0));
}
