//! Where a dangling `material:binding` points into a MaterialX document: the
//! file and the material name inside it. Nothing is parsed here, so the
//! frontend can decide what to do with the document later.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use openusd::sdf;
use openusd::usd::{self, PrimPredicate, SchemaBase, Stage};
use openusd::vt::Value;
use openusd_schemas::shade::{AttributeType, Connectable, Input, Material, ProducerFilter, Shader};
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use serde::{Deserialize, Serialize};

use crate::materials::{authored, texture_file};
use crate::parser::{clean, display_path};

/// The MaterialX document a material binding points into, and the material
/// inside it the binding names.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct MtlxSource {
    pub file_path: String,
    pub material_name: String,
}

/// One document's declaration scan, stamped with the file facts that produced
/// it. A rewrite changes at least the length or the modification time.
struct CachedDeclarations {
    len: u64,
    modified: Option<SystemTime>,
    names: HashSet<String>,
}

/// Owner-thread `.mtlx` declaration cache: one read+XML scan per candidate
/// document per edit epoch, checked against the file's (len, mtime) stamp.
/// Owned beside ResolveMemo and cleared with it after every committed mutation
/// (ResolveMemo::clear), so a scan is reused within one edit epoch but not
/// across edits; deliberately not a process-global map so stages cannot share
/// stale file facts.
#[derive(Default)]
pub struct MtlxMemo {
    declarations: HashMap<String, CachedDeclarations>,
    #[cfg(test)]
    reads: usize,
}

impl MtlxMemo {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.declarations.clear();
    }

    /// Whether the document at `file_path` declares a material named
    /// `material_name`. An unreadable or unstatable file answers `false` and
    /// is not cached, so a repaired file is retried on the next lookup.
    // shortcut: stamp is (len, mtime); same-second same-length rewrite on a
    // coarse filesystem stays cached until the stage reopens or memo clears
    fn declares_material(&mut self, file_path: &str, material_name: &str) -> bool {
        let Ok(metadata) = std::fs::metadata(file_path) else {
            self.declarations.remove(file_path);
            return false;
        };
        let len = metadata.len();
        let modified = metadata.modified().ok();
        if let Some(cached) = self.declarations.get(file_path) {
            if cached.len == len && cached.modified == modified {
                return cached.names.contains(material_name);
            }
        }
        let Ok(text) = read_document(file_path) else {
            self.declarations.remove(file_path);
            return false;
        };
        #[cfg(test)]
        {
            self.reads += 1;
        }
        let names = declared_materials(&text);
        let declared = names.contains(material_name);
        self.declarations.insert(
            file_path.to_string(),
            CachedDeclarations {
                len,
                modified,
                names,
            },
        );
        declared
    }
}

/// The MaterialX document behind the binding target `target_path`, `None` when
/// no ancestor of the target references a `.mtlx` file. The target prim is
/// never composed, so its reference arcs are read from its ancestors' paths;
/// the first arc whose file declares a material of the target's name wins, and
/// the first arc stands when none does. Fail-soft: a broken path, a partial
/// read or a document that is not MaterialX is no match, never an error.
pub fn source_for(stage: &Stage, target_path: &str) -> Option<MtlxSource> {
    source_for_with_memo(stage, target_path, &mut MtlxMemo::new())
}

/// `source_for` through a stage-owned `MtlxMemo`, so repeated lookups within
/// one edit epoch do not re-read and re-scan the same candidate documents.
pub fn source_for_with_memo(
    stage: &Stage,
    target_path: &str,
    memo: &mut MtlxMemo,
) -> Option<MtlxSource> {
    let target = sdf::try_into_path(target_path).ok()?;
    let material_name = target.name()?.to_string();
    let mut arcs = Vec::new();
    for ancestor in target.ancestors() {
        arcs.extend(mtlx_arcs(stage, &ancestor));
    }
    let first = arcs.first()?;
    let chosen = arcs
        .iter()
        .find(|(asset_path, layer_dir)| {
            let file_path = resolved(asset_path, layer_dir.as_deref());
            memo.declares_material(&file_path, &material_name)
        })
        .unwrap_or(first);
    Some(MtlxSource {
        file_path: resolved(&chosen.0, chosen.1.as_deref()),
        material_name,
    })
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

/// Every material element name the document `text` declares. A malformed
/// document answers what it declared before the parse stopped.
fn declared_materials(text: &str) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut reader = Reader::from_str(text);
    loop {
        match reader.read_event() {
            Ok(Event::Start(element)) | Ok(Event::Empty(element)) => {
                if let Some(name) = material_element_name(&element) {
                    names.insert(name);
                }
            }
            Ok(Event::Eof) | Err(_) => return names,
            Ok(_) => {}
        }
    }
}

fn material_element_name(element: &BytesStart) -> Option<String> {
    if !matches!(
        element.name().as_ref(),
        "surfacematerial" | "material" | "volumematerial"
    ) {
        return None;
    }
    element.attributes().flatten().find_map(|attribute| {
        if attribute.key.as_ref() != "name" {
            return None;
        }
        attribute
            .normalized_value(XmlVersion::Explicit1_0)
            .ok()
            .map(|name| name.to_string())
    })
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

/// An inline MaterialX graph extracted from a Material's `outputs:mtlx:surface`
/// terminal, shaped like the frontend `MtlxMaterial` so the same channel
/// mapping reads both a `.mtlx` document and an embedded graph.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct EmbeddedMtlx {
    pub name: String,
    pub surface_type: String,
    pub constants: BTreeMap<String, EmbeddedConstant>,
    pub images: Vec<EmbeddedImage>,
    pub normal_maps: Vec<EmbeddedNormalMap>,
    pub authored_inputs: Vec<String>,
    pub node_types: Vec<String>,
    pub unresolved: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct EmbeddedConstant {
    pub value: Vec<f64>,
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct EmbeddedImage {
    pub name: String,
    pub file_path: String,
    pub color_space: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct EmbeddedNormalMap {
    pub name: String,
    pub file_path: String,
}

fn err(error: impl std::fmt::Display) -> String {
    format!("failed to read embedded MaterialX: {}", error)
}

/// The MaterialX graph `material` authors inline through `outputs:mtlx:surface`.
/// `None` when there is no such terminal or the terminal is not a MaterialX
/// surface shader. Unknown graph content marks the surface input unresolved;
/// only composition failures are errors.
pub fn embedded_from_material(material: &Material) -> Result<Option<EmbeddedMtlx>, String> {
    let Some(terminal) = material.surface_source(&["mtlx"]).map_err(err)? else {
        return Ok(None);
    };
    let Some(shader) = terminal.sources().iter().find_map(|source| source.shader()) else {
        return Ok(None);
    };
    let Some(surface_type) = shader
        .node_def()
        .shader_id()
        .map_err(err)?
        .as_deref()
        .and_then(surface_type)
    else {
        return Ok(None);
    };

    let material_name = material
        .prim()
        .path()
        .name()
        .unwrap_or_default()
        .to_string();
    let mut graph = GraphCollector::new(surface_type);
    for input in shader.inputs().map_err(err)? {
        let input_name = input.base_name().to_string();
        let attribute = input.attribute();
        let has_authored = attribute.has_authored_value().map_err(err)?;
        let connected = !attribute.connections().map_err(err)?.is_empty();
        if !has_authored && !connected {
            continue;
        }
        graph.authored_inputs.insert(input_name.clone());
        let type_name = attribute
            .type_name()
            .map_err(err)?
            .map(|type_name| type_name.as_str().to_string())
            .unwrap_or_default();
        if has_authored {
            if let Some(value) = authored(&input)? {
                if let Some(numbers) = numeric(&value) {
                    graph.constants.insert(
                        input_name.clone(),
                        EmbeddedConstant {
                            value: numbers,
                            type_name: type_name.clone(),
                        },
                    );
                }
            }
        }
        let mut ancestors = HashSet::new();
        if !walk_input(
            &input,
            &input_name,
            Some(&type_name),
            false,
            0,
            &mut ancestors,
            &mut graph,
        )? {
            graph.unresolved.push(input_name);
        }
    }
    Ok(Some(graph.finish(material_name)))
}

const MAX_GRAPH_DEPTH: usize = 32;
const MAX_GRAPH_VISITS: usize = 4096;

struct GraphCollector {
    surface_type: String,
    constants: BTreeMap<String, EmbeddedConstant>,
    images: Vec<EmbeddedImage>,
    image_nodes: HashSet<String>,
    normal_maps: Vec<EmbeddedNormalMap>,
    normal_nodes: HashSet<String>,
    authored_inputs: BTreeSet<String>,
    node_types: BTreeSet<String>,
    unresolved: Vec<String>,
    visits: usize,
}

impl GraphCollector {
    fn new(surface_type: &str) -> Self {
        Self {
            surface_type: surface_type.to_string(),
            constants: BTreeMap::new(),
            images: Vec::new(),
            image_nodes: HashSet::new(),
            normal_maps: Vec::new(),
            normal_nodes: HashSet::new(),
            authored_inputs: BTreeSet::new(),
            node_types: BTreeSet::from([surface_type.to_string()]),
            unresolved: Vec::new(),
            visits: 0,
        }
    }

    fn finish(self, name: String) -> EmbeddedMtlx {
        EmbeddedMtlx {
            name,
            surface_type: self.surface_type,
            constants: self.constants,
            images: self.images,
            normal_maps: self.normal_maps,
            authored_inputs: self.authored_inputs.into_iter().collect(),
            node_types: self.node_types.into_iter().collect(),
            unresolved: self.unresolved,
        }
    }
}

fn surface_type(id: &str) -> Option<&'static str> {
    match id {
        "ND_standard_surface_surfaceshader" => Some("standard_surface"),
        "ND_open_pbr_surface_surfaceshader" => Some("open_pbr_surface"),
        _ => None,
    }
}

fn node_type(id: &str) -> String {
    if let Some(surface_type) = surface_type(id) {
        return surface_type.to_string();
    }
    if id == "ND_image" || id.starts_with("ND_image_") {
        return "image".to_string();
    }
    if id == "ND_normalmap" {
        return "normalmap".to_string();
    }
    id.to_string()
}

fn walk_input(
    input: &Input,
    root_name: &str,
    constant_type: Option<&str>,
    normal: bool,
    depth: usize,
    ancestors: &mut HashSet<String>,
    graph: &mut GraphCollector,
) -> Result<bool, String> {
    let attribute = input.attribute();
    if attribute.connections().map_err(err)?.is_empty() {
        return Ok(true);
    }
    if depth > MAX_GRAPH_DEPTH {
        return Ok(false);
    }
    let Ok(producers) = input.value_producing_attributes(ProducerFilter::Any) else {
        return Ok(false);
    };
    if producers.is_empty() {
        return Ok(false);
    }

    let mut complete = true;
    for producer in producers {
        match producer.attribute_type() {
            AttributeType::Input => {
                let Some(type_name) = constant_type else {
                    continue;
                };
                let Some(value) = authored_attribute(producer.attribute())? else {
                    continue;
                };
                let Some(numbers) = numeric(&value) else {
                    continue;
                };
                graph.constants.insert(
                    root_name.to_string(),
                    EmbeddedConstant {
                        value: numbers,
                        type_name: type_name.to_string(),
                    },
                );
            }
            AttributeType::Output => {
                let prim = producer.attribute().prim();
                match Shader::from_prim(prim.clone()).map_err(err)? {
                    Some(shader) => {
                        if !visit_shader(&shader, root_name, normal, depth + 1, ancestors, graph)? {
                            complete = false;
                        }
                    }
                    None => {
                        if let Some(prim_type) = prim.type_name().map_err(err)? {
                            graph.node_types.insert(prim_type.as_str().to_string());
                        }
                    }
                }
            }
        }
    }
    Ok(complete)
}

fn visit_shader(
    shader: &Shader,
    root_name: &str,
    normal: bool,
    depth: usize,
    ancestors: &mut HashSet<String>,
    graph: &mut GraphCollector,
) -> Result<bool, String> {
    if depth > MAX_GRAPH_DEPTH {
        return Ok(false);
    }
    graph.visits += 1;
    if graph.visits > MAX_GRAPH_VISITS {
        return Ok(false);
    }
    let path = shader.path().as_str().to_string();
    if !ancestors.insert(path.clone()) {
        return Ok(false);
    }
    let id = shader.node_def().shader_id().map_err(err)?;
    let category = id.as_ref().map(|id| node_type(id.as_str()));
    if let Some(category) = &category {
        graph.node_types.insert(category.clone());
    }
    if category.as_deref() == Some("image") {
        record_image(shader, &path, root_name, normal, graph)?;
    }
    let under_normal = normal || category.as_deref() == Some("normalmap");
    let mut complete = true;
    for input in shader.inputs().map_err(err)? {
        if !walk_input(
            &input,
            root_name,
            None,
            under_normal,
            depth + 1,
            ancestors,
            graph,
        )? {
            complete = false;
        }
    }
    ancestors.remove(&path);
    Ok(complete)
}

fn record_image(
    shader: &Shader,
    path: &str,
    root_name: &str,
    normal: bool,
    graph: &mut GraphCollector,
) -> Result<(), String> {
    let file = shader.input("file");
    if !file.attribute().is_defined().map_err(err)? {
        return Ok(());
    }
    let Some(file_path) = texture_file(&file)? else {
        return Ok(());
    };
    if file_path.is_empty() {
        return Ok(());
    }
    if normal {
        if graph.normal_nodes.insert(path.to_string()) {
            graph.normal_maps.push(EmbeddedNormalMap {
                name: root_name.to_string(),
                file_path,
            });
        }
    } else if graph.image_nodes.insert(path.to_string()) {
        let color_space = image_color_space(&file, shader)?;
        graph.images.push(EmbeddedImage {
            name: root_name.to_string(),
            file_path,
            color_space,
        });
    }
    Ok(())
}

fn image_color_space(file: &Input, shader: &Shader) -> Result<String, String> {
    let space = match file.attribute().color_space().map_err(err)? {
        Some(space) => Some(space.as_str().to_string()),
        None => shader
            .prim()
            .metadata::<Value>("colorSpace")
            .map_err(err)?
            .and_then(|value| value.try_as_token())
            .map(|token| token.as_str().to_string()),
    };
    Ok(if space.as_deref() == Some("srgb_texture") {
        "sRGB"
    } else {
        "raw"
    }
    .to_string())
}

fn authored_attribute(attribute: &usd::Attribute) -> Result<Option<Value>, String> {
    if !attribute.has_authored_value().map_err(err)? {
        return Ok(None);
    }
    attribute.value_at::<Value>(None).map_err(err)
}

fn numeric(value: &Value) -> Option<Vec<f64>> {
    let numbers = match value {
        Value::Uchar(v) => vec![*v as f64],
        Value::Half(v) => vec![v.to_f32() as f64],
        Value::Float(v) => vec![*v as f64],
        Value::Double(v) => vec![*v],
        Value::Int(v) => vec![*v as f64],
        Value::Uint(v) => vec![*v as f64],
        Value::Int64(v) => vec![*v as f64],
        Value::Uint64(v) => vec![*v as f64],
        Value::Vec2h(v) => vec![v.x.to_f32() as f64, v.y.to_f32() as f64],
        Value::Vec2f(v) => vec![v.x as f64, v.y as f64],
        Value::Vec2d(v) => vec![v.x, v.y],
        Value::Vec2i(v) => vec![v.x as f64, v.y as f64],
        Value::Vec3h(v) => vec![
            v.x.to_f32() as f64,
            v.y.to_f32() as f64,
            v.z.to_f32() as f64,
        ],
        Value::Vec3f(v) => vec![v.x as f64, v.y as f64, v.z as f64],
        Value::Vec3d(v) => vec![v.x, v.y, v.z],
        Value::Vec3i(v) => vec![v.x as f64, v.y as f64, v.z as f64],
        Value::Vec4h(v) => vec![
            v.x.to_f32() as f64,
            v.y.to_f32() as f64,
            v.z.to_f32() as f64,
            v.w.to_f32() as f64,
        ],
        Value::Vec4f(v) => vec![v.x as f64, v.y as f64, v.z as f64, v.w as f64],
        Value::Vec4d(v) => vec![v.x, v.y, v.z, v.w],
        Value::Vec4i(v) => vec![v.x as f64, v.y as f64, v.z as f64, v.w as f64],
        _ => return None,
    };
    numbers
        .iter()
        .all(|number| number.is_finite())
        .then_some(numbers)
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

    use super::{
        clean, document_paths, image_paths, read_document, resolved, source_for,
        source_for_with_memo, MtlxMemo,
    };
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

        let embedded = embedded_material(&stage, "/World/Looks/GraphMaterial");
        assert_eq!(embedded.surface_type, "open_pbr_surface");
        assert_eq!(embedded.node_types, vec!["open_pbr_surface"]);
        assert!(embedded.constants.is_empty());
        assert!(embedded.authored_inputs.is_empty());
    }

    #[test]
    fn embedded_mtlx_direct_child_surface_resolves() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let (path, id) = resolved_surface_shader(&stage, "/World/Looks/DirectMaterial");
        assert_eq!(path, "/World/Looks/DirectMaterial/Surface");
        assert_eq!(id, "ND_open_pbr_surface_surfaceshader");
    }

    fn embedded_material(stage: &Stage, path: &str) -> super::EmbeddedMtlx {
        let prim = stage.prim(path).expect("the material prim composes");
        let material = Material::from_prim(prim)
            .expect("the material query succeeds")
            .expect("the prim is a Material");
        super::embedded_from_material(&material)
            .expect("embedded MaterialX extraction succeeds")
            .expect("the material authors an embedded MaterialX surface")
    }

    fn assert_close(actual: &[f64], expected: &[f64]) {
        assert_eq!(actual.len(), expected.len(), "value length");
        for (actual, expected) in actual.iter().zip(expected) {
            assert!(
                (actual - expected).abs() < 1e-6,
                "expected {expected}, got {actual}"
            );
        }
    }

    #[test]
    fn embedded_mtlx_graph_reports_surface_constants_and_images() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/GraphMaterial");

        assert_eq!(embedded.name, "GraphMaterial");
        assert_eq!(embedded.surface_type, "standard_surface");
        assert_close(
            &embedded
                .constants
                .get("base_color")
                .expect("base_color")
                .value,
            &[0.8, 0.8, 0.8],
        );
        assert_eq!(
            embedded.constants.get("base_color").unwrap().type_name,
            "color3f"
        );
        assert_close(
            &embedded
                .constants
                .get("roughness")
                .expect("roughness")
                .value,
            &[0.4],
        );
        assert_close(
            &embedded
                .constants
                .get("specular_roughness")
                .expect("the interface constant resolves")
                .value,
            &[0.3],
        );
        assert_eq!(
            embedded.authored_inputs,
            vec![
                "base_color",
                "emission_color",
                "normal",
                "roughness",
                "specular_roughness",
            ]
        );
        assert_eq!(
            embedded.node_types,
            vec!["image", "normalmap", "standard_surface"]
        );
        assert_eq!(embedded.images.len(), 1);
        assert_eq!(embedded.images[0].name, "emission_color");
        assert_eq!(embedded.images[0].color_space, "raw");
        assert!(
            Path::new(&embedded.images[0].file_path).is_file(),
            "the relative texture path resolves: {}",
            embedded.images[0].file_path
        );
        assert!(embedded.images[0].file_path.ends_with("checker.png"));
        assert_eq!(embedded.normal_maps.len(), 1);
        assert_eq!(embedded.normal_maps[0].name, "normal");
        assert!(
            Path::new(&embedded.normal_maps[0].file_path).is_file(),
            "the normalmap image resolves: {}",
            embedded.normal_maps[0].file_path
        );
        assert!(embedded.unresolved.is_empty());
    }

    #[test]
    fn embedded_mtlx_srgb_image_is_tagged() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/TaggedImageMaterial");

        assert_eq!(embedded.images.len(), 1);
        assert_eq!(embedded.images[0].name, "base_color");
        assert_eq!(embedded.images[0].color_space, "sRGB");
        assert!(embedded.images[0].file_path.ends_with("checker.png"));
    }

    #[test]
    fn embedded_mtlx_srgb_image_reads_prim_metadata_color_space() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/MetadataTaggedMaterial");

        assert_eq!(embedded.images.len(), 1);
        assert_eq!(embedded.images[0].color_space, "sRGB");
    }

    #[test]
    fn embedded_mtlx_direct_child_reports_constants() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/DirectMaterial");

        assert_eq!(embedded.name, "DirectMaterial");
        assert_eq!(embedded.surface_type, "open_pbr_surface");
        assert_close(
            &embedded
                .constants
                .get("roughness")
                .expect("roughness")
                .value,
            &[0.25],
        );
        assert_eq!(embedded.authored_inputs, vec!["roughness"]);
        assert_eq!(embedded.node_types, vec!["open_pbr_surface"]);
        assert!(embedded.images.is_empty());
        assert!(embedded.normal_maps.is_empty());
        assert!(embedded.unresolved.is_empty());
    }

    #[test]
    fn embedded_mtlx_custom_data_only_input_is_ignored() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/DirectMaterial");

        assert!(!embedded.constants.contains_key("metallic"));
        assert!(!embedded
            .authored_inputs
            .iter()
            .any(|name| name == "metallic"));
    }

    #[test]
    fn embedded_mtlx_texture_resolves_against_override_layer() {
        let dir = tempfile::tempdir().expect("a scratch directory");
        let base = dir.path().join("base");
        let referring = dir.path().join("referring");
        std::fs::create_dir_all(base.join("tex")).expect("base texture directory");
        std::fs::create_dir_all(referring.join("tex")).expect("referring texture directory");
        std::fs::write(base.join("tex/same.png"), b"base").expect("base texture");
        std::fs::write(referring.join("tex/same.png"), b"referring").expect("referring texture");
        std::fs::write(
            base.join("base.usda"),
            r#"#usda 1.0
(
    defaultPrim = "World"
)

def Xform "World"
{
    def Material "Material"
    {
        token outputs:mtlx:surface.connect = </World/Material/Surface.outputs:out>

        def Shader "Surface"
        {
            uniform token info:id = "ND_standard_surface_surfaceshader"
            color3f inputs:base_color.connect = </World/Material/Image.outputs:out>
            token outputs:out
        }

        def Shader "Image"
        {
            uniform token info:id = "ND_image_color3"
            asset inputs:file = @tex/same.png@
            token outputs:out
        }
    }
}
"#,
        )
        .expect("base layer");
        let root = referring.join("root.usda");
        std::fs::write(
            &root,
            r#"#usda 1.0

def Xform "World" (
    prepend references = @../base/base.usda@
)
{
    over "Material"
    {
        over "Image"
        {
            asset inputs:file = @tex/same.png@
        }
    }
}
"#,
        )
        .expect("referring layer");

        let (stage, _) = open_stage(&root).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Material");
        assert_eq!(embedded.images.len(), 1);
        assert_eq!(embedded.images[0].name, "base_color");
        let resolved = Path::new(&embedded.images[0].file_path)
            .canonicalize()
            .expect("the resolved image exists");
        assert_eq!(
            resolved,
            referring.join("tex/same.png").canonicalize().unwrap(),
            "the override's layer anchors the relative path"
        );
        assert_ne!(
            resolved,
            base.join("tex/same.png").canonicalize().unwrap(),
            "the base layer's file is not selected"
        );
    }

    #[test]
    fn embedded_mtlx_unknown_shader_is_reported() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/UnknownMaterial");

        assert_eq!(embedded.surface_type, "standard_surface");
        assert_eq!(
            embedded.node_types,
            vec!["ND_mystery_node", "standard_surface"]
        );
        assert_eq!(embedded.authored_inputs, vec!["base_color"]);
        assert!(embedded.constants.is_empty());
        assert!(embedded.unresolved.is_empty());
    }

    #[test]
    fn embedded_mtlx_missing_image_file_is_reported_without_error() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/MissingImageFileMaterial");

        assert_eq!(embedded.authored_inputs, vec!["base_color"]);
        assert_eq!(embedded.images.len(), 1);
        assert_eq!(embedded.images[0].name, "base_color");
        assert!(embedded.images[0].file_path.ends_with("missing.png"));
        assert!(
            !Path::new(&embedded.images[0].file_path).exists(),
            "the fixture image file is absent"
        );
        assert!(embedded.unresolved.is_empty());
    }

    #[test]
    fn embedded_mtlx_image_without_file_keeps_the_input_authored() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/NoFileImageMaterial");

        assert_eq!(embedded.authored_inputs, vec!["base_color"]);
        assert_eq!(embedded.node_types, vec!["image", "standard_surface"]);
        assert!(embedded.images.is_empty());
        assert!(embedded.unresolved.is_empty());
    }

    #[test]
    fn embedded_mtlx_broken_producer_is_unresolved() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/BrokenMaterial");

        assert_eq!(embedded.unresolved, vec!["base_color"]);
        assert_eq!(embedded.authored_inputs, vec!["base_color"]);
        assert_eq!(embedded.node_types, vec!["standard_surface"]);
    }

    #[test]
    fn embedded_mtlx_cyclic_producer_is_unresolved() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/Looks/CyclicMaterial");

        assert_eq!(embedded.unresolved, vec!["base_color"]);
        assert_eq!(embedded.authored_inputs, vec!["base_color"]);
        assert_eq!(
            embedded.node_types,
            vec!["ND_mix_color3", "standard_surface"]
        );
    }

    #[test]
    fn wide_diamond_walk_terminates() {
        let (stage, _) = open_stage(&fixture("deep_chain.usda")).expect("stage opens");
        let embedded = embedded_material(&stage, "/World/DeepMaterial");

        assert_eq!(embedded.unresolved, vec!["base_color"]);
        assert_eq!(embedded.authored_inputs, vec!["base_color"]);
    }

    #[test]
    fn embedded_mtlx_absent_terminal_returns_none() {
        let (stage, _) = open_stage(&embedded_fixture()).expect("stage opens");
        for path in ["/World/Looks/NoMtlxSurface", "/World/Looks/BareMaterial"] {
            let prim = stage.prim(path).expect("the material prim composes");
            let material = Material::from_prim(prim)
                .expect("the material query succeeds")
                .expect("the prim is a Material");
            assert_eq!(
                super::embedded_from_material(&material).expect("no composition failure"),
                None,
                "{path} has no mtlx surface terminal"
            );
        }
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
        let expected = clean(&dir.path().join("tex/a.jpg").to_string_lossy());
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
    fn source_for_reuses_cached_declarations_within_a_memo() {
        let (stage, _) = open_stage(&fixture("multiple.usda")).expect("stage opens");
        let mut memo = MtlxMemo::new();
        let first =
            source_for_with_memo(&stage, "/World/Looks/M_Rough", &mut memo).expect("a source");
        assert!(first.file_path.replace('\\', "/").ends_with("second.mtlx"));
        let reads = memo.reads;
        assert_eq!(reads, 2, "both candidate documents were scanned once");

        let again =
            source_for_with_memo(&stage, "/World/Looks/M_Rough", &mut memo).expect("a source");
        assert_eq!(again, first);
        assert_eq!(memo.reads, reads, "repeat lookup reads no file");

        let textured =
            source_for_with_memo(&stage, "/World/Looks/M_Textured", &mut memo).expect("a source");
        assert!(textured
            .file_path
            .replace('\\', "/")
            .ends_with("with_texture.mtlx"));
        assert_eq!(
            memo.reads, reads,
            "per-file declarations serve other materials"
        );

        let fallback =
            source_for_with_memo(&stage, "/World/Looks/M_Absent", &mut memo).expect("a source");
        assert!(fallback
            .file_path
            .replace('\\', "/")
            .ends_with("with_texture.mtlx"));
        assert_eq!(
            memo.reads, reads,
            "a miss across cached files reads nothing"
        );

        memo.clear();
        source_for_with_memo(&stage, "/World/Looks/M_Rough", &mut memo).expect("a source");
        assert_eq!(memo.reads, reads + 2, "clear drops the cached declarations");
    }

    #[test]
    fn source_for_rescans_a_changed_document_and_retries_unreadable_ones() {
        let dir = tempfile::tempdir().expect("a scratch directory");
        let fixtures = fixture("");
        let usda = dir.path().join("multiple.usda");
        std::fs::copy(fixtures.join("multiple.usda"), &usda).expect("copy stage");
        std::fs::copy(
            fixtures.join("with_texture.mtlx"),
            dir.path().join("with_texture.mtlx"),
        )
        .expect("copy first document");
        let second = dir.path().join("second.mtlx");
        std::fs::copy(fixtures.join("second.mtlx"), &second).expect("copy second document");

        let (stage, _) = open_stage(&usda).expect("stage opens");
        let mut memo = MtlxMemo::new();
        let chosen =
            source_for_with_memo(&stage, "/World/Looks/M_Rough", &mut memo).expect("a source");
        assert!(chosen.file_path.replace('\\', "/").ends_with("second.mtlx"));

        // Rewrite the declaring document without M_Rough and with a new length:
        // the stamp changes, so the next lookup rescans and falls back to the
        // first arc.
        std::fs::write(&second, "<materialx version=\"1.39\">\n</materialx>\n")
            .expect("rewrite document");
        let rescanned =
            source_for_with_memo(&stage, "/World/Looks/M_Rough", &mut memo).expect("a source");
        assert!(
            rescanned
                .file_path
                .replace('\\', "/")
                .ends_with("with_texture.mtlx"),
            "changed stamp rescans: {}",
            rescanned.file_path
        );

        // A missing candidate is never cached: once it appears it is read.
        let missing = dir.path().join("appearing.mtlx");
        let appears = dir.path().join("appears.usda");
        std::fs::write(
            &appears,
            "#usda 1.0\n(defaultPrim = \"World\")\ndef Xform \"World\"\n{\n    def Scope \"Looks\" (\n        prepend references = [@./appearing.mtlx@</MaterialX/Materials>]\n    )\n    {\n    }\n}\n",
        )
        .expect("write stage");
        let (appears_stage, _) = open_stage(&appears).expect("stage opens");
        source_for_with_memo(&appears_stage, "/World/Looks/M_New", &mut memo);
        std::fs::write(
            &missing,
            "<materialx version=\"1.39\">\n  <surfacematerial name=\"M_New\" type=\"material\" />\n</materialx>\n",
        )
        .expect("write document");
        let now = source_for_with_memo(&appears_stage, "/World/Looks/M_New", &mut memo)
            .expect("a source");
        assert!(now.file_path.replace('\\', "/").ends_with("appearing.mtlx"));
    }

    #[test]
    fn source_for_picks_the_arc_that_defines_the_material() {
        let (stage, _) = open_stage(&fixture("multiple.usda")).expect("stage opens");

        let second = source_for(&stage, "/World/Looks/M_Rough").expect("a source");
        assert_eq!(second.material_name, "M_Rough");
        assert!(
            second.file_path.replace('\\', "/").ends_with("second.mtlx"),
            "the second arc declares it: {}",
            second.file_path
        );

        let first = source_for(&stage, "/World/Looks/M_Textured").expect("a source");
        assert_eq!(first.material_name, "M_Textured");
        assert!(
            first
                .file_path
                .replace('\\', "/")
                .ends_with("with_texture.mtlx"),
            "the first arc declares it: {}",
            first.file_path
        );

        let fallback = source_for(&stage, "/World/Looks/M_Absent").expect("a source");
        assert_eq!(fallback.material_name, "M_Absent");
        assert!(
            fallback
                .file_path
                .replace('\\', "/")
                .ends_with("with_texture.mtlx"),
            "no candidate declares it, so the first arc is kept: {}",
            fallback.file_path
        );

        let skipped = source_for(&stage, "/World/Missing/M_Rough").expect("a source");
        assert_eq!(skipped.material_name, "M_Rough");
        assert!(
            skipped
                .file_path
                .replace('\\', "/")
                .ends_with("second.mtlx"),
            "an unreadable arc is skipped: {}",
            skipped.file_path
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
