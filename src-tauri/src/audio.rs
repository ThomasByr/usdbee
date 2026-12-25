//! UsdMedia audio introspection: every audio prim in a composed stage ->
//! `AudioSourceInfo` for the frontend's audio manager. Pure over openusd
//! types; in the app this runs inside the stage-owner thread (`GetAudioSources`
//! arm) once per request.
//!
//! Detection is by prim type name and confirmed by an authored `filePath`
//! carrying a known audio extension. Missing attributes fall back to the
//! UsdMedia schema defaults; an unresolvable file path is `None`, never an
//! error.

use std::sync::Arc;

use openusd::gf;
use openusd::sdf::{self, AssetPath};
use openusd::usd::{Prim, PrimPredicate, Stage};
use openusd::vt::Value;
use serde::{Deserialize, Serialize};

use crate::parser::display_path;
use crate::values;

/// One confirmed audio prim, as the frontend's audio manager consumes it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct AudioSourceInfo {
    /// Composed prim path, e.g. `/World/Audio`.
    pub path: Arc<str>,
    pub name: Arc<str>,
    /// e.g. `SpatialAudio`, `CharacterAudioSource`.
    pub type_name: Arc<str>,
    /// Resolved absolute disk path; `None` when unresolvable or missing.
    pub file_path: Option<String>,
    /// Schema fallback 1.0; clamped to >= 0.
    pub gain: f64,
    /// `"spatial" | "nonSpatial"`; unknown token -> `"spatial"`.
    pub aural_mode: String,
    /// One of the 5 UsdMedia tokens; unknown -> `"onceFromStart"`.
    pub playback_mode: String,
    /// Timecode, fallback 0.0.
    pub start_time: f64,
    /// Timecode, fallback 0.0.
    pub end_time: f64,
    /// Seconds, fallback 0.0.
    pub media_offset: f64,
    /// World matrix at default time, same convention as
    /// `RenderNode::transform`; identity on failure.
    pub transform: [f64; 16],
}

const AUDIO_EXTENSIONS: [&str; 8] = [
    ".mp3", ".m4a", ".wav", ".aiff", ".aif", ".ogg", ".flac", ".opus",
];

const PLAYBACK_MODES: [&str; 5] = [
    "onceFromStart",
    "onceFromStartToEnd",
    "loopFromStart",
    "loopFromStartToEnd",
    "loopFromStage",
];

const DEFAULT_AURAL_MODE: &str = "spatial";
const DEFAULT_PLAYBACK_MODE: &str = "onceFromStart";
const DEFAULT_GAIN: f64 = 1.0;

fn err(error: impl std::fmt::Display) -> String {
    format!("failed to read audio prim: {}", error)
}

/// Every confirmed audio prim reachable from the stage root, in traversal
/// order. A per-prim read error drops only that prim.
pub fn serialize_audio_sources(stage: &Stage) -> Result<Vec<AudioSourceInfo>, String> {
    let mut sources = Vec::new();
    stage
        .traverse(PrimPredicate::DEFAULT, |path| {
            if let Ok(Some(source)) = audio_source(stage, path) {
                sources.push(source);
            }
        })
        .map_err(|error| format!("failed to walk stage for audio prims: {}", error))?;
    Ok(sources)
}

fn audio_source(stage: &Stage, path: &sdf::Path) -> Result<Option<AudioSourceInfo>, String> {
    let prim = stage.prim(path.clone()).map_err(err)?;
    if !prim.is_valid().map_err(err)? {
        return Ok(None);
    }
    let type_name = prim
        .type_name()
        .map_err(err)?
        .map(|name| name.to_string())
        .unwrap_or_default();
    if !is_audio_prim(&type_name) {
        return Ok(None);
    }
    let Some(asset) = authored_file(&prim)? else {
        return Ok(None);
    };
    if !has_audio_extension(asset.asset_path()) {
        return Ok(None);
    }

    let gain = number(attribute_value(&prim, "gain"))
        .unwrap_or(DEFAULT_GAIN)
        .max(0.0);
    let aural_mode = match token(&attribute_value(&prim, "auralMode")) {
        Some("nonSpatial") => "nonSpatial",
        _ => DEFAULT_AURAL_MODE,
    }
    .to_string();
    let playback_mode = token(&attribute_value(&prim, "playbackMode"))
        .filter(|token| PLAYBACK_MODES.contains(token))
        .unwrap_or(DEFAULT_PLAYBACK_MODE)
        .to_string();
    let start_time = number(attribute_value(&prim, "startTime")).unwrap_or(0.0);
    let end_time = number(attribute_value(&prim, "endTime")).unwrap_or(0.0);
    let media_offset = number(attribute_value(&prim, "mediaOffset")).unwrap_or(0.0);
    let transform = values::world_transform(&prim, None)
        .ok()
        .flatten()
        .unwrap_or(gf::Mat4d::IDENTITY.0);

    Ok(Some(AudioSourceInfo {
        path: Arc::from(path.to_string()),
        name: Arc::from(path.name().unwrap_or_default()),
        type_name: Arc::from(type_name),
        file_path: asset.resolved_path().map(display_path),
        gain,
        aural_mode,
        playback_mode,
        start_time,
        end_time,
        media_offset,
        transform,
    }))
}

fn is_audio_prim(type_name: &str) -> bool {
    let lower = type_name.to_ascii_lowercase();
    type_name == "SpatialAudio"
        || type_name.ends_with("AudioSource")
        || lower.contains("audio")
        || lower.contains("sound")
}

fn has_audio_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    AUDIO_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
}

/// The authored `filePath` asset; `None` when unauthored or empty (`@@`).
fn authored_file(prim: &Prim) -> Result<Option<AssetPath>, String> {
    let attribute = prim.attribute("filePath");
    if !attribute.has_authored_value().map_err(err)? {
        return Ok(None);
    }
    Ok(match attribute.value_at::<Value>(None).map_err(err)? {
        Some(Value::AssetPath(asset)) if !asset.is_empty() => Some(asset),
        _ => None,
    })
}

/// A generic attribute read at the default time; missing or unreadable
/// attributes read as `None` so the caller's fallback applies.
fn attribute_value(prim: &Prim, name: &str) -> Option<Value> {
    let attribute = prim.attribute(name);
    if !attribute.is_defined().ok()? {
        return None;
    }
    attribute.value_at::<Value>(None).ok()?
}

fn number(value: Option<Value>) -> Option<f64> {
    match value? {
        Value::Double(v) => Some(v),
        Value::Float(v) => Some(v as f64),
        Value::Int(v) => Some(v as f64),
        Value::Uint(v) => Some(v as f64),
        Value::Int64(v) => Some(v as f64),
        Value::Uint64(v) => Some(v as f64),
        Value::Half(v) => Some(v.to_f32() as f64),
        Value::TimeCode(v) => Some(v.value()),
        _ => None,
    }
}

fn token(value: &Option<Value>) -> Option<&str> {
    match value.as_ref()? {
        Value::Token(token) => Some(token.as_str()),
        Value::String(text) => Some(text.as_str()),
        _ => None,
    }
}
