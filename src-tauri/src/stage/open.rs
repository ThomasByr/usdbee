use crate::fetcher::get_usdbee_cache_dir;
use crate::parser::display_path;
use crate::resolver::stage_resolver;
use openusd::usd::{InitialLoadSet, PrimPredicate, Stage};
use openusd::vt;
use serde::{Deserialize, Serialize};
use std::any::Any;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub(crate) fn panic_message(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|message| (*message).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_string())
}

pub(crate) fn panic_reply<T>(payload: Box<dyn Any + Send>) -> Result<T, String> {
    Err(format!(
        "internal stage error: {}",
        panic_message(payload.as_ref())
    ))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageInfo {
    // The keyed map's id of the stage this info describes; 0 only in infos
    // built before an owner stamps the real id (the free open_stage
    // entry point used by read-only tests).
    pub stage_id: u64,
    pub root_layer: String,
    pub time_codes_per_second: f64,
    pub start_time_code: f64,
    pub end_time_code: f64,
    pub composition_errors: Vec<String>,
    // Limits the loader reports but which do not fail the open (skipped
    // unsupported files). The UI shows these neutrally, apart from errors.
    #[serde(default)]
    pub composition_notices: Vec<String>,
    // "Y" or "Z"; anything the stage authors or we fail to read falls
    // back to "Y", the USD spec default (fail-soft with a warn).
    #[serde(default)]
    pub up_axis: String,
}

/// One open stage as list_stages reports it: the id commands address it
/// by, its root layer identifier, and how many of its layers carry
/// unsaved edits (from the owner's dirty ledger).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageSummary {
    pub stage_id: u64,
    pub root_identifier: String,
    pub dirty_count: u32,
}

/// Users read one repeated format error per file as a failed open, and the
/// scene did open, so unsupported-format reports collapse into one notice
/// and leave `errors` holding real composition failures only. MaterialX
/// documents have no registered format either, but the frontend resolver
/// reads them, so their format errors are dropped instead of grouped: the
/// approximation notice reports what it could not map.
fn split_composition_messages(errors: Vec<String>) -> (Vec<String>, Vec<String>) {
    const MARKER: &str = "no file format registered for ";
    let mut files: Vec<String> = Vec::new();
    let mut handled = vec![false; errors.len()];
    for (index, error) in errors.iter().enumerate() {
        let Some(at) = error.rfind(MARKER) else {
            continue;
        };
        let path = error[at + MARKER.len()..].trim();
        let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
        if is_mtlx_document(name) {
            handled[index] = true;
            continue;
        }
        if !files.iter().any(|seen| seen == name) {
            files.push(name.to_owned());
        }
    }
    // A lone unreadable file keeps its own message: grouping it would add
    // nothing and hide the path that says which file it was.
    let grouped = files.len() >= 2;
    let mut kept = Vec::with_capacity(errors.len());
    for (index, error) in errors.into_iter().enumerate() {
        if handled[index] || (grouped && error.contains(MARKER)) {
            continue;
        }
        kept.push(error);
    }
    if !grouped {
        return (Vec::new(), kept);
    }
    let mut named = files.iter().take(6).cloned().collect::<Vec<_>>().join(", ");
    if files.len() > 6 {
        named.push_str(", …");
    }
    let notice = format!(
        "{} files skipped (unsupported format): {}",
        files.len(),
        named
    );
    (vec![notice], kept)
}

fn is_mtlx_document(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".mtlx")
}

fn normalized_up_axis(token: &str) -> String {
    if token == "Y" || token == "Z" {
        token.to_owned()
    } else {
        log::warn!(
            "unrecognized stage upAxis '{}' — treating as USD default \"Y\"",
            token
        );
        "Y".to_owned()
    }
}

// Stage-level `upAxis` metadata; tokens arrive as `Value::Token` (usda
// authors) or `Value::String` (binary/programmatic authors).
fn stage_up_axis(stage: &Stage) -> String {
    match stage.stage_metadata("upAxis") {
        Ok(Some(vt::Value::Token(token))) => normalized_up_axis(token.as_str()),
        Ok(Some(vt::Value::String(value))) => normalized_up_axis(&value),
        Ok(Some(other)) => {
            log::warn!(
                "unexpected upAxis value type ({:?}) — treating as USD default \"Y\"",
                other
            );
            "Y".to_owned()
        }
        Ok(None) => "Y".to_owned(),
        Err(e) => {
            log::warn!(
                "failed to read stage upAxis ({}) — treating as USD default \"Y\"",
                e
            );
            "Y".to_owned()
        }
    }
}

/// A fresh, empty session layer file for one stage open. The builder's
/// `session_layer` takes a path the resolver reads, so the default edit
/// target is a real (private, never saved) layer on disk; each open gets
/// its own so previous edits never leak into a reopened stage.
pub(crate) fn session_layer_file() -> Result<PathBuf, String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = get_usdbee_cache_dir().join("sessions");
    fs::create_dir_all(&dir)
        .map_err(|e| format!("failed to create session dir {}: {}", dir.display(), e))?;
    let path = dir.join(format!(
        "session-{}-{}.usda",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    // shortcut: one tiny session file per open accumulates in the cache dir
    // until the OS temp sweep; session edits are never saved, so a delete-on-
    // stage-close is the only cleanup ever needed
    fs::write(&path, "#usda 1.0\n")
        .map_err(|e| format!("failed to write session layer {}: {}", path.display(), e))?;
    Ok(path)
}

pub fn open_stage(path: &Path) -> Result<(Stage, StageInfo), String> {
    open_stage_with_session(path, || session_layer_file().ok())
}

pub(crate) fn open_stage_with_session(
    path: &Path,
    session_layer: impl FnOnce() -> Option<PathBuf>,
) -> Result<(Stage, StageInfo), String> {
    let path_str = path
        .to_str()
        .ok_or_else(|| format!("USD stage path is not valid UTF-8: {}", path.display()))?;
    let resolver = stage_resolver();
    let mut builder = Stage::builder()
        // Registers every enabled openusd-schemas family so `is_a`/
        // `from_prim` detection and schema-declared fallbacks resolve
        // (Task 3; Mesh topology declares no fallback, so the
        // missing-topology Err semantics of tessellation are unchanged).
        .schema_registry(openusd_schemas::schema_registry())
        .resolver(resolver)
        .load(InitialLoadSet::LoadAll);
    // The stage must open WITH a session layer (the default edit target);
    // when creation fails the stage still opens read-only and mutations
    // return a readable error instead of silently authoring into the root.
    let session = session_layer().filter(|path| path.to_str().is_some());
    if let Some(path) = session.as_deref().and_then(Path::to_str) {
        builder = builder.session_layer(path);
    }
    let discard_session = |message: String| {
        if let Some(path) = &session {
            if let Err(e) = fs::remove_file(path) {
                log::warn!("could not delete session layer {}: {}", path.display(), e);
            }
        }
        message
    };
    let stage = builder.open(path_str).map_err(|e| {
        discard_session(format!(
            "Failed to open USD stage '{}': {}",
            path.display(),
            e
        ))
    })?;
    if let Err(e) = stage.traverse(PrimPredicate::ALL, |_| {}) {
        drop(stage);
        return Err(discard_session(format!(
            "Failed to compose USD stage '{}': {}",
            path.display(),
            e
        )));
    }
    if let Some(target) = stage.edit_target_session() {
        if let Err(e) = stage.set_edit_target(target) {
            log::warn!(
                "could not select the session edit target ({}); edits stay on {}",
                e,
                stage.edit_target().layer_identifier()
            );
        }
    } else {
        log::warn!(
            "{} opened without a session layer; edits are disabled",
            path.display()
        );
    }

    let split = split_composition_messages(
        stage
            .composition_errors()
            .into_iter()
            .map(|e| e.to_string())
            .collect(),
    );
    let info = StageInfo {
        stage_id: 0,
        root_layer: display_path(stage.root_layer().identifier()),
        time_codes_per_second: stage.time_codes_per_second(),
        start_time_code: stage.start_time_code(),
        end_time_code: stage.end_time_code(),
        composition_errors: split.1,
        composition_notices: split.0,
        up_axis: stage_up_axis(&stage),
    };

    Ok((stage, info))
}

#[cfg(test)]
mod open_stage_session_tests {
    use super::*;

    #[test]
    fn failed_open_session_file_is_deleted() {
        let dir = tempfile::tempdir().expect("temp dir should be created");
        let bad = dir.path().join("bad.usda");
        fs::write(&bad, "not a USD stage").expect("bad stage should be written");
        let session = dir.path().join("session.usda");
        fs::write(&session, "#usda 1.0\n").expect("session layer should be written");

        let error = open_stage_with_session(&bad, || Some(session.clone()))
            .expect_err("garbage stage must fail to open");
        assert!(
            error.contains("Failed to open USD stage"),
            "unexpected error: {error}"
        );
        assert!(
            !session.exists(),
            "failed open left its session layer behind: {}",
            session.display()
        );
    }
}

#[cfg(test)]
mod composition_error_grouping_tests {
    use super::split_composition_messages as split;

    fn unsupported(path: &str) -> String {
        format!(
            "malformed Reference layer @{}@ at /scene/materials{{x=1}}mtlx: no file format registered for {}",
            path, path
        )
    }

    fn shader_ball(extension: &str) -> Vec<String> {
        // The four files the StandardShaderBall scene references, in the order
        // the crate reports them.
        [
            "plastic_openpbr",
            "gold_openpbr",
            "glass_openpbr",
            "bubblegum_openpbr",
        ]
        .iter()
        .map(|name| {
            unsupported(&format!(
                "/assets/full_assets/StandardShaderBall/example_materials/{}.{}",
                name, extension
            ))
        })
        .collect()
    }

    // Four per-file format errors read as a failed open, but the scene
    // opened; one notice replaces them, and only real errors stay errors.
    #[test]
    fn four_unsupported_files_collapse_into_one_notice() {
        let mut errors = shader_ball("mdl");
        errors.push("unresolved reference prim </missing> in @/a.usda@".to_string());
        let (notices, kept) = split(errors);
        assert_eq!(
            notices,
            vec![
                "4 files skipped (unsupported format): plastic_openpbr.mdl, gold_openpbr.mdl, glass_openpbr.mdl, bubblegum_openpbr.mdl"
                    .to_string()
            ]
        );
        assert_eq!(
            kept,
            vec!["unresolved reference prim </missing> in @/a.usda@".to_string()],
            "unrelated messages stay verbatim, in their original order"
        );
    }

    // MaterialX documents have no registered format either, but the frontend
    // resolver reads them: the notice reports what it could not map, so the
    // crate's format error must not claim the file was skipped.
    #[test]
    fn mtlx_files_are_not_reported_as_skipped() {
        let mut errors = shader_ball("mtlx");
        errors.push(unsupported("/deep/model.mdl"));
        errors.push(unsupported("/deep/texture.tx"));
        errors.push("unresolved reference prim </missing> in @/a.usda@".to_string());
        let (notices, kept) = split(errors);
        assert_eq!(
            notices,
            vec!["2 files skipped (unsupported format): model.mdl, texture.tx".to_string()]
        );
        assert_eq!(
            kept,
            vec!["unresolved reference prim </missing> in @/a.usda@".to_string()]
        );
    }

    // Nothing else unreadable: no notice at all, and the MaterialX format
    // errors do not surface as errors either.
    #[test]
    fn only_mtlx_format_errors_leave_no_message() {
        let (notices, kept) = split(shader_ball("mtlx"));
        assert!(notices.is_empty(), "{:?}", notices);
        assert!(kept.is_empty(), "{:?}", kept);
    }

    // Basenames only: four long absolute paths make the notice unreadable.
    #[test]
    fn notice_names_basenames_and_counts_distinct_files() {
        let errors = vec![
            unsupported("/deep/a.mdl"),
            unsupported("/deep/b.mdl"),
            unsupported("/deep/a.mdl"),
        ];
        let (notices, kept) = split(errors);
        assert_eq!(
            notices,
            vec!["2 files skipped (unsupported format): a.mdl, b.mdl".to_string()]
        );
        assert!(kept.is_empty(), "{:?}", kept);
    }

    // One unreadable file is worth its own message, path included, and it
    // stays an error rather than a notice.
    #[test]
    fn a_single_unsupported_file_stays_verbatim() {
        let errors = vec![unsupported("/deep/only.mdl")];
        let (notices, kept) = split(errors.clone());
        assert!(notices.is_empty(), "{:?}", notices);
        assert_eq!(kept, errors);
    }

    // The same file reported twice is one file, so nothing is grouped.
    #[test]
    fn a_file_reported_twice_is_not_grouped() {
        let errors = vec![unsupported("/deep/same.mdl"), unsupported("/deep/same.mdl")];
        let (notices, kept) = split(errors.clone());
        assert!(notices.is_empty(), "{:?}", notices);
        assert_eq!(kept, errors);
    }

    // Long lists stay readable: six names, then an ellipsis.
    #[test]
    fn seven_files_list_six_names_then_an_ellipsis() {
        let errors: Vec<String> = (1..=7)
            .map(|i| unsupported(&format!("/deep/{}.mdl", i)))
            .collect();
        let (notices, kept) = split(errors);
        assert_eq!(
            notices,
            vec![
                "7 files skipped (unsupported format): 1.mdl, 2.mdl, 3.mdl, 4.mdl, 5.mdl, 6.mdl, …"
                    .to_string()
            ]
        );
        assert!(kept.is_empty(), "{:?}", kept);
    }

    // Unrelated messages keep their exact text and relative order.
    #[test]
    fn unrelated_messages_are_untouched_and_keep_their_order() {
        let errors = vec![
            "first: no such prim".to_string(),
            "second: no file format registered for x".to_string(),
            "third: no such layer".to_string(),
        ];
        let (notices, kept) = split(errors.clone());
        assert!(notices.is_empty(), "{:?}", notices);
        assert_eq!(kept, errors);
    }
}
