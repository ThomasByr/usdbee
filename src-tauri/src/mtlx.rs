//! Where a dangling `material:binding` points into a MaterialX document: the
//! file and the material name inside it. Nothing is parsed here, so the
//! frontend can decide what to do with the document later.

use std::path::{Path, PathBuf};

use openusd::sdf;
use openusd::usd::{PrimPredicate, Stage};
use openusd::vt::Value;
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use serde::{Deserialize, Serialize};

use crate::parser::{clean, display_path};

/// The MaterialX document a material binding points into, and the material
/// inside it the binding names.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct MtlxSource {
    pub file_path: String,
    pub material_name: String,
}

/// The MaterialX document behind the binding target `target_path`, `None` when
/// no ancestor of the target references a `.mtlx` file. The target prim is
/// never composed, so its reference arcs are read from its ancestors' paths;
/// the nearest ancestor carrying one wins. Fail-soft: a broken path, a partial
/// read or a document that is not MaterialX is no source, never an error.
pub fn source_for(stage: &Stage, target_path: &str) -> Option<MtlxSource> {
    let target = sdf::try_into_path(target_path).ok()?;
    let material_name = target.name()?.to_string();
    for ancestor in target.ancestors() {
        let Some((asset_path, layer_dir)) = mtlx_arc(stage, &ancestor) else {
            continue;
        };
        return Some(MtlxSource {
            file_path: resolved(&asset_path, layer_dir.as_deref()),
            material_name,
        });
    }
    None
}

/// Every MaterialX document the stage's prims reference, resolved against the
/// layer that authors each arc, deduplicated and sorted.
pub(crate) fn document_paths(stage: &Stage) -> Vec<String> {
    let mut arcs: Vec<(String, Option<PathBuf>)> = Vec::new();
    let _ = stage.traverse(PrimPredicate::DEFAULT, |path| {
        arcs.extend(mtlx_arcs(stage, path));
    });
    let mut documents: Vec<String> = arcs
        .iter()
        .map(|(asset_path, layer_dir)| resolved(asset_path, layer_dir.as_deref()))
        .collect();
    documents.sort();
    documents.dedup();
    documents
}

/// The first `.mtlx` asset the prim's reference arcs name, with the directory
/// of the layer that authors the arc: a relative asset path anchors there.
fn mtlx_arc(stage: &Stage, path: &sdf::Path) -> Option<(String, Option<PathBuf>)> {
    mtlx_arcs(stage, path).into_iter().next()
}

/// Every `.mtlx` asset the prim's own reference arcs name, each with the
/// directory of the layer that authors it, strongest site first.
fn mtlx_arcs(stage: &Stage, path: &sdf::Path) -> Vec<(String, Option<PathBuf>)> {
    let mut arcs = Vec::new();
    let Ok(prim) = stage.prim(path.clone()) else {
        return arcs;
    };
    if !prim.is_valid().unwrap_or(false) {
        return arcs;
    }
    let Ok(sites) = prim.prim_stack() else {
        return arcs;
    };
    // Strongest spec first, so a stronger layer's arcs outrank a weaker one's.
    for site in sites {
        let Ok(layer) = site.layer.try_borrow() else {
            continue;
        };
        let Ok(Some(spec)) = layer.prim(site.path.clone()) else {
            continue;
        };
        let Some(Value::ReferenceListOp(op)) = spec.field("references").ok().flatten() else {
            continue;
        };
        // Composition order: an explicit list replaces the weaker opinions,
        // otherwise prepends, adds and appends follow it.
        let explicit = op.is_explicit();
        let mut items = Vec::new();
        if explicit {
            items.extend(op.explicit_items());
        } else {
            items.extend(op.prepended_items());
            items.extend(op.added_items());
            items.extend(op.appended_items());
        }
        // A delete removes the reference it equals in full (asset, prim path,
        // layer offset, custom data), as C++ `SdfReference::operator==` does.
        let deleted = op.deleted_items();
        for reference in items.iter().filter(|item| !deleted.contains(item)) {
            if reference.asset_path.to_ascii_lowercase().ends_with(".mtlx") {
                arcs.push((reference.asset_path.clone(), layer_dir(&layer)));
            }
        }
        if explicit {
            // An explicit list replaces every weaker arc, so none of them
            // composes either.
            break;
        }
    }
    arcs
}

/// The directory of the layer that authors an arc, `None` for an anonymous
/// layer: it has no location for a relative asset path to anchor to.
fn layer_dir(layer: &sdf::Layer) -> Option<PathBuf> {
    let identifier = layer.resolved_path()?;
    Some(
        Path::new(identifier)
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .to_path_buf(),
    )
}

/// `asset_path` anchored to `layer_dir`, when that file exists. A missing file,
/// or no anchor at all, keeps the authored spelling, as `materials::texture_file`
/// does.
fn resolved(asset_path: &str, layer_dir: Option<&Path>) -> String {
    let authored = Path::new(asset_path);
    let anchored: PathBuf = if authored.is_absolute() {
        authored.to_path_buf()
    } else {
        match layer_dir {
            Some(layer_dir) if !layer_dir.as_os_str().is_empty() => layer_dir.join(authored),
            _ => return asset_path.to_string(),
        }
    };
    let anchored: PathBuf = anchored.components().collect();
    if anchored.is_file() {
        display_path(&anchored.to_string_lossy())
    } else {
        asset_path.to_string()
    }
}

/// Every image file the MaterialX document `text` names: each `file` input
/// value, once, in the authored order, anchored to `base_dir`. Fail-soft: a
/// document that stops parsing answers what it named so far.
pub fn image_paths(text: &str, base_dir: &Path) -> Vec<String> {
    let mut paths: Vec<String> = Vec::new();
    let mut reader = Reader::from_str(text);
    loop {
        match reader.read_event() {
            Ok(Event::Start(element)) | Ok(Event::Empty(element)) => {
                let Some(value) = file_input(&element) else {
                    continue;
                };
                let path = anchored(base_dir, &value);
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            Ok(_) => {}
        }
    }
    paths
}

/// The `value` of an `<input name="file">` element's attributes.
fn file_input(element: &BytesStart) -> Option<String> {
    if element.name().as_ref() != "input" {
        return None;
    }
    let mut names_a_file = false;
    let mut value = None;
    for attribute in element.attributes().flatten() {
        // An attribute the parser cannot normalize says nothing about the rest.
        let Ok(normalized) = attribute.normalized_value(XmlVersion::Explicit1_0) else {
            continue;
        };
        match attribute.key.as_ref() {
            "name" if normalized == "file" => names_a_file = true,
            "value" => value = Some(normalized.to_string()),
            _ => {}
        }
    }
    value.filter(|value| names_a_file && !value.is_empty())
}

/// `value` anchored to `base_dir`: an absent file keeps the joined spelling, so
/// the scan reports it as the missing file it is.
fn anchored(base_dir: &Path, value: &str) -> String {
    let authored = Path::new(value);
    let path = if authored.is_absolute() {
        authored.to_path_buf()
    } else {
        base_dir.join(authored)
    };
    clean(&path.components().collect::<PathBuf>().to_string_lossy())
}

/// The largest MaterialX document the frontend gets to read. A document past
/// this is refused instead of shipped across the IPC bridge.
const MAX_DOCUMENT_BYTES: u64 = 10 * 1024 * 1024;

/// The UTF-8 text of the MaterialX document at `path`. Nothing is parsed here;
/// the frontend decides what the text means.
pub fn read_document(path: &str) -> Result<String, String> {
    let file = Path::new(path);
    let size = std::fs::metadata(file)
        .map_err(|e| format!("failed to read {}: {}", path, e))?
        .len();
    if size > MAX_DOCUMENT_BYTES {
        return Err(format!(
            "MaterialX document too large: {} is {} bytes, the limit is {}",
            path, size, MAX_DOCUMENT_BYTES
        ));
    }
    let bytes = std::fs::read(file).map_err(|e| format!("failed to read {}: {}", path, e))?;
    String::from_utf8(bytes).map_err(|_| format!("not UTF-8 text: {}", path))
}

/// The text of one MaterialX document. The stage id is checked only, so a
/// stale frontend read after the stage closed fails like any stage-scoped
/// command; no part of this read touches the stage owner.
///
/// The path is frontend-supplied on purpose: the Tauri asset protocol already
/// serves every in-scope path to the local bundle, so confinement does not
/// rest here. It lives in the frontend resolver (src/lib/materialx/resolve.ts),
/// which passes only the paths this backend reported.
#[tauri::command]
pub async fn get_mtlx_document(
    stage_id: u64,
    file_path: String,
    state: tauri::State<'_, crate::stage::StageState>,
) -> Result<String, String> {
    state.sender(stage_id)?;
    read_document(&file_path)
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::{document_paths, image_paths, read_document, resolved};
    use crate::materials::material_info;
    use crate::stage::open_stage;
    use openusd::usd::{SchemaBase, Stage};
    use openusd_schemas::shade::Material;

    fn embedded_fixture() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/embedded_mtlx.usda")
    }

    fn resolved_surface_shader(stage: &Stage, material_path: &str) -> (String, String) {
        let prim = stage
            .prim(material_path)
            .expect("the material prim composes");
        let material = Material::from_prim(prim)
            .expect("the material query succeeds")
            .expect("the prim is a Material");
        let terminal = material
            .surface_source(&["mtlx"])
            .expect("the surface query succeeds")
            .expect("the mtlx surface terminal resolves");
        assert_eq!(terminal.render_context().as_str(), "mtlx");
        let shader = terminal
            .sources()
            .first()
            .expect("one surface source")
            .shader()
            .expect("the source is a Shader");
        let id = shader
            .node_def()
            .shader_id()
            .expect("the shader id query succeeds")
            .expect("the shader authors info:id");
        (shader.path().as_str().to_string(), id.as_str().to_string())
    }

    #[test]
    fn embedded_mtlx_nodegraph_surface_resolves() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let (path, id) = resolved_surface_shader(&stage, "/World/Looks/GraphMaterial");
        assert_eq!(path, "/World/Looks/GraphMaterial/mtlx/standard_surface");
        assert_eq!(id, "ND_standard_surface_surfaceshader");
    }

    #[test]
    fn embedded_mtlx_variant_changes_resolved_shader() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let (_, first) = resolved_surface_shader(&stage, "/World/Looks/GraphMaterial");
        assert_eq!(first, "ND_standard_surface_surfaceshader");

        stage
            .prim("/World/Looks")
            .expect("the variant prim exists")
            .variant_sets()
            .set_selection("material_model", "open_pbr_surface")
            .expect("the variant selection authors");

        let (path, second) = resolved_surface_shader(&stage, "/World/Looks/GraphMaterial");
        assert_eq!(path, "/World/Looks/GraphMaterial/mtlx/open_pbr_surface");
        assert_eq!(second, "ND_open_pbr_surface_surfaceshader");
    }

    #[test]
    fn embedded_mtlx_direct_child_surface_resolves() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let (path, id) = resolved_surface_shader(&stage, "/World/Looks/DirectMaterial");
        assert_eq!(path, "/World/Looks/DirectMaterial/Surface");
        assert_eq!(id, "ND_open_pbr_surface_surfaceshader");
    }

    fn fixture(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/mtlx")
            .join(name)
    }

    fn source(name: &str, prim_path: &str) -> super::MtlxSource {
        let (stage, _) = open_stage(&fixture(name)).expect("stage opens");
        material_info(&stage, prim_path)
            .expect("material data")
            .mtlx_source
            .expect("the binding points into a MaterialX document")
    }

    #[test]
    fn mtlx_material_answers_source() {
        let (stage, _) = open_stage(&fixture("bound.usda")).expect("stage opens");
        let info = material_info(&stage, "/World/Mesh").expect("material data");
        assert_eq!(info.surface, None, "nothing is parsed yet");
        let source = info.mtlx_source.expect("a MaterialX binding is reported");
        assert_eq!(source.material_name, "M_King_B");
        assert!(
            source.file_path.ends_with("King_mat.mtlx"),
            "resolved to the document itself: {}",
            source.file_path
        );
        assert!(
            Path::new(&source.file_path).is_file(),
            "an existing document is reported as an absolute path: {}",
            source.file_path
        );
    }

    #[test]
    fn non_mtlx_binding_answers_no_source() {
        let (stage, _) = open_stage(&fixture("usda_look.usda")).expect("stage opens");
        let info = material_info(&stage, "/World/Mesh").expect("material data");
        assert_eq!(info.surface, None);
        assert_eq!(
            info.mtlx_source, None,
            "a .usda look layer is not MaterialX"
        );
    }

    #[test]
    fn nested_reference_path_resolves_source() {
        let source = source("nested.usda", "/World/Mesh");
        assert_eq!(
            source.material_name, "M_King_B",
            "the binding target names the material, not the reference's prim path"
        );
        assert!(source.file_path.ends_with("broken.mtlx"));
    }

    #[test]
    fn relative_asset_path_anchors_to_the_referencing_layer() {
        let source = source("relative.usda", "/World/Mesh");
        assert_eq!(source.material_name, "M_Foo");
        assert!(
            Path::new(&source.file_path).is_file(),
            "anchored to the sublayer that authors the arc: {}",
            source.file_path
        );
        assert!(
            source
                .file_path
                .replace('\\', "/")
                .ends_with("sub/look.mtlx"),
            "got {}",
            source.file_path
        );
    }

    #[test]
    fn nearest_ancestor_arc_wins() {
        let source = source("nearest.usda", "/World/Mesh");
        assert_eq!(source.material_name, "M_Foo");
        assert!(
            source
                .file_path
                .replace('\\', "/")
                .ends_with("sub/look.mtlx"),
            "the inner scope carries the nearest arc, not the outer one: {}",
            source.file_path
        );
    }

    #[test]
    fn explicit_reference_list_without_mtlx_answers_no_source() {
        let (stage, _) = open_stage(&fixture("explicit.usda")).expect("stage opens");
        let info = material_info(&stage, "/World/Mesh").expect("material data");
        assert_eq!(
            info.mtlx_source, None,
            "an explicit list on a stronger layer replaces the weaker layer's arc"
        );
    }

    #[test]
    fn deleted_arc_is_not_a_source() {
        let (stage, _) = open_stage(&fixture("deleted.usda")).expect("stage opens");
        let info = material_info(&stage, "/World/Mesh").expect("material data");
        assert_eq!(
            info.mtlx_source, None,
            "the layer deletes the reference it prepends"
        );
    }

    #[test]
    fn image_paths_keeps_unresolved_spelling() {
        let text = r#"<materialx version="1.39">
  <image name="base" type="color3">
    <input name="file" type="filename" value="tex/missing.jpg" />
  </image>
</materialx>"#;
        let dir = Path::new("scene");
        assert_eq!(
            image_paths(text, dir),
            vec!["scene/tex/missing.jpg".to_string()],
            "an absent image keeps the authored spelling, anchored to the document"
        );
        assert_eq!(
            image_paths(text, Path::new("")),
            vec!["tex/missing.jpg".to_string()],
            "no directory to anchor to keeps the authored spelling"
        );
    }

    #[test]
    fn image_paths_ignores_non_file_inputs() {
        let text = r#"<materialx version="1.39">
  <open_pbr_surface name="surface" type="surfaceshader">
    <input name="value" type="color3" value="1, 0, 0" />
  </open_pbr_surface>
</materialx>"#;
        assert_eq!(image_paths(text, Path::new("")), Vec::<String>::new());
    }

    #[test]
    fn image_paths_resolves_files_once_each() {
        let dir = tempfile::tempdir().expect("a scratch directory");
        std::fs::create_dir_all(dir.path().join("tex")).expect("a texture directory");
        std::fs::write(dir.path().join("tex/a.jpg"), b"x").expect("an image to find");
        let text = r#"<materialx version="1.39">
  <image name="base" type="color3">
    <input name="file" type="filename" value="tex/a.jpg" />
  </image>
  <image name="rough" type="float">
    <input name="file" type="filename" value="tex/a.jpg" />
  </image>
</materialx>"#;
        let expected = dir.path().join("tex/a.jpg").to_string_lossy().to_string();
        assert_eq!(
            image_paths(text, dir.path()),
            vec![expected],
            "one entry for a file two nodes share"
        );
    }

    #[test]
    fn image_paths_finds_nested_inputs_whatever_the_attribute_order() {
        // Single quotes, an attribute authored before the one naming the file,
        // and an input deep inside a nodegraph are all ordinary MaterialX.
        // A sibling attribute the parser cannot normalize must not hide the
        // file it sits beside.
        let text = r#"<materialx version="1.39">
  <nodegraph name="Graph">
    <image name="base" type="color3">
      <input value='tex/nested.jpg' name="file" colorspace="&unknown;" />
    </image>
  </nodegraph>
</materialx>"#;
        assert_eq!(
            image_paths(text, Path::new("")),
            vec!["tex/nested.jpg".to_string()]
        );
    }

    #[test]
    fn image_paths_ignores_a_file_attribute_on_another_element() {
        let text = r#"<materialx version="1.39">
  <parameter name="file" value="tex/parameter.jpg" />
  <image name="base" type="color3">
    <input name="file" value="tex/input.jpg" />
  </image>
</materialx>"#;
        assert_eq!(
            image_paths(text, Path::new("")),
            vec!["tex/input.jpg".to_string()],
            "only an input names a file"
        );
    }

    #[test]
    fn document_paths_reports_each_document_once_in_order() {
        let (stage, _) = open_stage(&fixture("two_documents.usda")).expect("stage opens");

        let documents = document_paths(&stage);

        let names: Vec<String> = documents
            .iter()
            .map(|document| {
                Path::new(document)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        assert_eq!(
            names,
            vec!["second.mtlx", "with_texture.mtlx"],
            "one entry per document, sorted, though one arc is authored twice"
        );
        for document in &documents {
            assert!(
                Path::new(document).is_file(),
                "an existing document is reported by its path: {}",
                document
            );
        }
    }

    #[test]
    fn read_document_returns_text() {
        let document = fixture("document.mtlx");
        let text = read_document(&document.to_string_lossy()).expect("the document reads");
        assert_eq!(text, "line one\nline two\nline three\n");
    }

    #[test]
    fn read_document_rejects_missing_file() {
        let missing = fixture("absent.mtlx");
        let error = read_document(&missing.to_string_lossy()).expect_err("no such document");
        assert!(
            error.contains("absent.mtlx"),
            "the error names the path: {}",
            error
        );
    }

    #[test]
    fn read_document_rejects_oversized_file() {
        let dir = tempfile::tempdir().expect("a scratch directory");
        let huge = dir.path().join("huge.mtlx");
        std::fs::write(&huge, vec![b'x'; (super::MAX_DOCUMENT_BYTES + 1) as usize])
            .expect("a file past the cap");
        let error = read_document(&huge.to_string_lossy()).expect_err("over the cap");
        assert!(
            error.contains("too large"),
            "the error names the cap: {}",
            error
        );
    }

    /// An anonymous layer has no anchor directory, so the authored spelling
    /// stands instead of a path resolved against the process working
    /// directory.
    #[test]
    fn empty_anchor_keeps_the_authored_spelling() {
        let dir = tempfile::tempdir_in(".").expect("a scratch directory beside the CWD");
        std::fs::write(dir.path().join("look.mtlx"), b"x").expect("a file to find");
        let authored = format!(
            "{}/./look.mtlx",
            dir.path().file_name().unwrap().to_string_lossy()
        );
        assert_eq!(
            resolved(&authored, Some(Path::new(""))),
            authored,
            "an empty anchor keeps the spelling instead of statting the CWD"
        );
        assert_eq!(resolved(&authored, None), authored, "no layer, no anchor");
    }
}
