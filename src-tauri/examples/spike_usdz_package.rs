// Diagnostic (openusd 0.9 upgrade, spec item 10): can `export_stage_as_usdz`
// collapse its two packaging passes into one `create_usdz_package` call?
// The two passes exist because the session layer composes over the root
// layer instead of being a dependency of it, so a walk from the original
// root never reaches it. 0.9's package walk reads a layer the stage already
// holds from memory, unsaved edits included, and rewrites every asset path
// it moves, so one root layer that sublayers [session snapshot, original
// root] may package the whole stack in a single pass.
//
// For each asset this packages it both ways, then prints the entry lists,
// the per-layer usda text, the asset paths and the clip metadata, so the
// difference is evidence rather than a guess.
//
// Result (clips_root.usda and CarbonFrameBike.usdz, both composed at frame
// 0): the collapse is not a drop-in. The single pass flattens the base
// layers into the outer package beside the session snapshot
// (`1/clips_root.usda`, `1/clip.usda`), while the two-pass export nests pass
// 1's package as `0/clips-base.usdz[scene.usda]`. Entries and their anchored
// paths therefore differ, which is the one thing the export's own
// round-trip tests pin, so `export_stage_as_usdz` keeps its two passes. Both
// outputs compose `size = 42.0` for the clip fixture, so the crate's walk is
// not the reason: the entry layout is.
//
// cargo run --manifest-path src-tauri/Cargo.toml --example spike_usdz_package
//   USD_PATH=<asset>  override the second asset (default CarbonFrameBike.usdz)

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use openusd::ar::DefaultResolver;
use openusd::sdf;
use openusd::usd::{InitialLoadSet, PrimPredicate, Stage};
use openusd::usd_utils::{create_usdz_package, Root};
use openusd::vt;
use usdbee_lib::stage::open_stage;

/// A stage over a layer the example wrote itself (the pass-2 root), whose
/// sublayers are all absolute paths.
fn compose(root: &Path, session: &Path) -> Result<Stage, String> {
    let stage = Stage::builder()
        .schema_registry(openusd_schemas::schema_registry())
        .resolver(DefaultResolver::new())
        .load(InitialLoadSet::LoadAll)
        .session_layer(session.to_string_lossy().into_owned())
        .open(root.to_string_lossy().as_ref())
        .map_err(|e| format!("failed to open {}: {}", root.display(), e))?;
    stage
        .traverse(PrimPredicate::ALL, |_| {})
        .map_err(|e| format!("failed to compose {}: {}", root.display(), e))?;
    Ok(stage)
}

/// A root layer over `sublayers`, in the order the stack needs.
fn root_layer(sublayers: &[String], name: &str) -> Result<sdf::Layer, String> {
    let mut layer = sdf::Layer::new_anonymous(name);
    layer
        .edit(|edit| {
            edit.data_mut().set_field(
                &sdf::Path::abs_root(),
                "subLayers",
                vt::Value::StringVec(sublayers.to_vec()),
            );
            Ok(())
        })
        .map_err(|e| format!("failed to build {}: {}", name, e))?;
    Ok(layer)
}

fn export_session(stage: &Stage, destination: &Path) -> Result<String, String> {
    let session = stage
        .session_layer()
        .ok_or_else(|| "the stage has no session layer".to_string())?;
    session
        .export(destination.to_string_lossy().as_ref())
        .map_err(|e| format!("failed to export the session layer: {}", e))?;
    Ok(destination.to_string_lossy().into_owned())
}

/// The current export: package the untouched stage, then compose the session
/// snapshot over that package and package the result.
fn two_pass(
    stage: &Stage,
    original_root: &str,
    work: &Path,
    label: &str,
) -> Result<PathBuf, String> {
    let base = work.join(format!("{}-base.usdz", label));
    create_usdz_package(stage, Root::Path(original_root), &base, Some("scene.usda"))
        .map_err(|e| format!("pass 1 failed: {}", e))?;
    let session = export_session(stage, &work.join(format!("{}-session.usda", label)))?;
    let root = root_layer(
        &[session, format!("{}[scene.usda]", base.display())],
        "spike-two-pass-root",
    )?;
    let root_path = work.join(format!("{}-root.usda", label));
    root.export(root_path.to_string_lossy().as_ref())
        .map_err(|e| format!("failed to write the pass-2 root: {}", e))?;
    let empty_session = work.join("empty-session.usda");
    let composed = compose(&root_path, &empty_session)?;
    let package = work.join(format!("{}-two-pass.usdz", label));
    create_usdz_package(
        &composed,
        Root::Path(root_path.to_string_lossy().as_ref()),
        &package,
        Some("scene.usda"),
    )
    .map_err(|e| format!("pass 2 failed: {}", e))?;
    Ok(package)
}

/// One pass: a root layer naming the session snapshot and the original root,
/// packaged from the live stage so the walk reads the held layers from memory.
fn single_pass(
    stage: &Stage,
    original_root: &str,
    work: &Path,
    label: &str,
) -> Result<PathBuf, String> {
    let session = export_session(stage, &work.join(format!("{}-session.usda", label)))?;
    let root = root_layer(
        &[session, original_root.to_string()],
        "spike-single-pass-root",
    )?;
    let package = work.join(format!("{}-single-pass.usdz", label));
    create_usdz_package(stage, Root::Layer(&root), &package, Some("scene.usda"))
        .map_err(|e| format!("single pass failed: {}", e))?;
    Ok(package)
}

/// Every entry of a usdz package: usda layers as text, anything else by size,
/// and a package nested in it walked the same way under a `outer[inner]`
/// name.
fn entries(package: &Path) -> Result<BTreeMap<String, String>, String> {
    entries_of(
        &fs::read(package).map_err(|e| format!("{}: {}", package.display(), e))?,
        package,
    )
}

fn entries_of(bytes: &[u8], package: &Path) -> Result<BTreeMap<String, String>, String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|e| format!("{}: {}", package.display(), e))?;
    let mut found = BTreeMap::new();
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|e| format!("{} entry {}: {}", package.display(), index, e))?;
        let name = entry
            .name()
            .map_err(|e| format!("{} entry {}: {}", package.display(), index, e))?
            .to_string();
        let mut content = Vec::new();
        std::io::Read::read_to_end(&mut entry, &mut content)
            .map_err(|e| format!("{} entry {}: {}", package.display(), name, e))?;
        if name.ends_with(".usdz") {
            for (inner, text) in entries_of(&content, Path::new(&name))? {
                found.insert(format!("{}[{}]", name, inner), text);
            }
        } else if name.ends_with(".usda") || name.ends_with(".usd") {
            found.insert(name, String::from_utf8_lossy(&content).into_owned());
        } else {
            found.insert(name, format!("<{} bytes>", content.len()));
        }
    }
    Ok(found)
}

/// The `@asset@` paths a layer authors.
fn asset_paths(text: &str) -> BTreeSet<String> {
    text.split('@')
        .skip(1)
        .step_by(2)
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
        .collect()
}

/// The clip metadata lines a layer authors.
fn clip_lines(text: &str) -> Vec<String> {
    text.lines()
        .filter(|line| {
            line.contains("clips") || line.contains("assetPaths") || line.contains("primPath")
        })
        .map(|line| line.trim().to_string())
        .collect()
}

fn summarize(entries: &BTreeMap<String, String>) -> (BTreeSet<String>, BTreeSet<String>) {
    let paths = entries
        .values()
        .flat_map(|text| asset_paths(text))
        .collect();
    let clips = entries.values().flat_map(|text| clip_lines(text)).collect();
    (paths, clips)
}

fn compare(label: &str, two: &Path, single: &Path, work: &Path) -> Result<bool, String> {
    let two_entries = entries(two)?;
    let single_entries = entries(single)?;
    println!("\n=== {} ===", label);
    println!(
        "two-pass entries: {:?}",
        two_entries.keys().collect::<Vec<_>>()
    );
    println!(
        "single  entries: {:?}",
        single_entries.keys().collect::<Vec<_>>()
    );

    let mut parity = two_entries.keys().eq(single_entries.keys());
    if label == "clips" {
        let two_value = composed_value(two, work, "/Model");
        let single_value = composed_value(single, work, "/Model");
        println!("two-pass composed /Model at frame 0: {}", two_value);
        println!("single   composed /Model at frame 0: {}", single_value);
        parity &= two_value == single_value;
    }
    for (name, two_text) in &two_entries {
        match single_entries.get(name) {
            Some(single_text) if single_text == two_text => {}
            Some(single_text) => {
                parity = false;
                println!(
                    "\n{}: text differs\n--- two-pass ---\n{}\n--- single ---\n{}",
                    name, two_text, single_text
                );
            }
            None => println!("\n{}: only in the two-pass package", name),
        }
    }
    for name in single_entries.keys() {
        if !two_entries.contains_key(name) {
            println!("\n{}: only in the single-pass package", name);
        }
    }

    let (two_paths, two_clips) = summarize(&two_entries);
    let (single_paths, single_clips) = summarize(&single_entries);
    println!("\ntwo-pass asset paths: {:?}", two_paths);
    println!("single   asset paths: {:?}", single_paths);
    let paths_equal = two_paths == single_paths;
    parity &= paths_equal;
    println!("\ntwo-pass clip metadata: {:?}", two_clips);
    println!("single   clip metadata: {:?}", single_clips);
    let clips_equal = two_clips == single_clips;
    parity &= clips_equal;
    println!(
        "\nverdict {}: entries {}, asset paths {}, clip metadata {}",
        label,
        if two_entries.keys().eq(single_entries.keys()) {
            "match"
        } else {
            "DIFFER"
        },
        if paths_equal { "match" } else { "DIFFER" },
        if clips_equal { "match" } else { "DIFFER" }
    );
    Ok(parity)
}

/// Marks the session layer unsaved with a root-level opinion.
fn author_session_override(stage: &Stage) -> Result<(), String> {
    let session = stage
        .session_layer()
        .ok_or_else(|| "no session layer".to_string())?;
    session
        .edit(|edit| {
            edit.data_mut().set_field(
                &sdf::Path::abs_root(),
                "customLayerData",
                vt::Value::String("spike".to_string()),
            );
            Ok(())
        })
        .map_err(|e| format!("session edit failed: {}", e))?;
    Ok(())
}

/// What the package composes to at `prim`, at frame 0: the clip question in
/// one line, since a dropped clip schedule leaves the attribute unauthored.
fn composed_value(package: &Path, work: &Path, prim: &str) -> String {
    let empty_session = work.join("value-session.usda");
    let _ = fs::write(&empty_session, "#usda 1.0\n");
    let stage = match compose(package, &empty_session) {
        Ok(stage) => stage,
        Err(error) => return format!("does not compose: {}", error),
    };
    match usdbee_lib::values::serialize_details(&stage, prim, Some(0.0)) {
        Ok(details) => details
            .attributes
            .iter()
            .find(|attribute| attribute.name == "size")
            .map(|attribute| format!("size = {}", attribute.value.data))
            .unwrap_or_else(|| "size not authored".to_string()),
        Err(error) => format!("{} does not compose: {}", prim, error),
    }
}

fn main() {
    let work = std::env::temp_dir().join(format!("usdbee-spike-usdz-{}", std::process::id()));
    fs::create_dir_all(&work).expect("work dir");
    fs::write(work.join("empty-session.usda"), "#usda 1.0\n").expect("empty session writes");

    let fixtures = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let carbon = std::env::var_os("USD_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../assets/full_assets/CarbonFrameBike/CarbonFrameBike.usdz")
        });

    for (label, asset) in [
        ("clips", fixtures.join("clips_root.usda")),
        ("carbon", carbon),
    ] {
        if !asset.exists() {
            println!(
                "\n=== {} ===\nskipped: {} is missing",
                label,
                asset.display()
            );
            continue;
        }
        let session = work.join(format!("{}-live-session.usda", label));
        fs::write(&session, "#usda 1.0\n").expect("session writes");
        let stage = match open_stage(&asset) {
            Ok((stage, _info)) => stage,
            Err(error) => {
                println!("\n=== {} ===\nskipped: {}", label, error);
                continue;
            }
        };
        // One authored override, so the session layer holds content: without
        // it the two-pass path degenerates to a single pass.
        if let Err(error) = author_session_override(&stage) {
            println!("\n=== {} ===\nsession override skipped: {}", label, error);
        }
        let original_root = stage.root_layer().identifier().to_string();
        let two = two_pass(&stage, &original_root, &work, label);
        let single = single_pass(&stage, &original_root, &work, label);
        match (two, single) {
            (Ok(two), Ok(single)) => match compare(label, &two, &single, &work) {
                Ok(parity) => println!(
                    "item 10: {} is {} candidate for the collapse",
                    label,
                    if parity { "a" } else { "NOT a" }
                ),
                Err(error) => println!("comparison failed: {}", error),
            },
            (Err(error), _) => println!("\n=== {} ===\ntwo-pass failed: {}", label, error),
            (_, Err(error)) => println!("\n=== {} ===\nsingle pass failed: {}", label, error),
        }
    }
    println!("\nwork dir kept for inspection: {}", work.display());
}
