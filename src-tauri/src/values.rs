use std::fmt;

use openusd::gf;
use openusd::sdf::{self, AssetPath, ListOp, ValueTypeName};
use openusd::tf::Token;
use openusd::usd::{Attribute, AttributeQuery, Prim, Stage, TimeCode};
use openusd::vt::Value;
use openusd_schemas::geom::XformOp;
use serde::{Deserialize, Serialize};

/// One resolved USD value as a tagged union: `type` names the value family
/// (bool, int, uint, int64, uint64, float, double, half, string, token,
/// assetpath, path, matrix4d, vec2f/2d, vec3i/f/d, vec4f/d, quatf, quatd,
/// color3f, color3d, path_array, plus `<family>_array` for every array),
/// `data` holds the JSON encoding: numbers, strings, arrays (row-major 16
/// numbers for matrix4d), `null` when unauthored.
///
/// Extensions beyond the brief's families (uchar, timecode, quath, half
/// vectors, matrix2d/3d, color4f/d) use their USD spelling so no known value
/// degrades to `unsupported`. `unsupported` carries a string representation.
/// A scalar `path` serializes as `path` and a `path[]` as `path_array`; both
/// carry their USD path spelling.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ValuePayload {
    pub r#type: String,
    pub data: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
}

/// A prim attribute with its value resolved at the queried time code
/// (including schema fallbacks). `authored` is false when no layer authored
/// a value; then `value` is either the schema fallback or `unauthored`.
/// `time: None` resolves the attribute's default value (not a time sample).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AttributeInfo {
    pub name: String,
    pub type_name: String,
    pub variability: String,
    pub authored: bool,
    pub value: ValuePayload,
}

/// One variant set on a prim: its options and the authored selection
/// (None when nothing authored an opinion for the set).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VariantSetInfo {
    pub name: String,
    pub authored_selection: Option<String>,
    pub options: Vec<String>,
}

/// Every variant set on one prim, as the stage-wide inventory reports it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrimVariantSets {
    pub path: String,
    pub sets: Vec<VariantSetInfo>,
}

/// Everything the inspector panel needs about one prim. `metadata` is a
/// list of (field, value) pairs — serialized as a JSON array of two-element
/// arrays so fields keep authoring order; the frontend mirror lives in
/// src/lib/stage/types.ts. Transforms are row-major 4x4 arrays (USD
/// convention: translation in the last row); a prim without an authored
/// `xformOpOrder` contributes the identity, and `None` is reserved for a
/// stack (this prim, or an ancestor for the world matrix) whose ops cannot
/// be evaluated — no data beats wrong data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrimDetails {
    pub path: String,
    pub type_name: String,
    pub kind: String,
    pub is_active: bool,
    pub is_instance: bool,
    pub is_instance_proxy: bool,
    pub is_abstract: bool,
    pub instance_of: Option<String>,
    pub attributes: Vec<AttributeInfo>,
    pub metadata: Vec<(String, ValuePayload)>,
    pub variant_sets: Vec<VariantSetInfo>,
    pub composition_arcs: Vec<String>,
    pub local_transform: Option<[f64; 16]>,
    pub world_transform: Option<[f64; 16]>,
}

pub fn unauthored() -> ValuePayload {
    ValuePayload {
        r#type: "unauthored".to_string(),
        data: serde_json::Value::Null,
        truncated: None,
        count: None,
    }
}

const MAX_ARRAY_ELEMENTS: usize = 4096;

fn nested_payload(payload: ValuePayload) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    object.insert("type".to_string(), serde_json::json!(payload.r#type));
    object.insert("data".to_string(), payload.data);
    if let Some(truncated) = payload.truncated {
        object.insert("truncated".to_string(), serde_json::json!(truncated));
    }
    if let Some(count) = payload.count {
        object.insert("count".to_string(), serde_json::json!(count));
    }
    serde_json::Value::Object(object)
}

fn bounded_array_json<T, F: Fn(&T) -> serde_json::Value>(
    items: &[T],
    to_json: F,
) -> (serde_json::Value, Option<usize>, Option<bool>) {
    let truncated = items.len() > MAX_ARRAY_ELEMENTS;
    let data = items
        .iter()
        .take(MAX_ARRAY_ELEMENTS)
        .map(to_json)
        .collect::<Vec<_>>();
    (
        serde_json::Value::Array(data),
        truncated.then_some(items.len()),
        truncated.then_some(true),
    )
}

fn array_payload<T, F: Fn(&T) -> serde_json::Value>(
    r#type: String,
    items: &[T],
    to_json: F,
) -> ValuePayload {
    let (data, count, truncated) = bounded_array_json(items, to_json);
    ValuePayload {
        r#type,
        data,
        truncated,
        count,
    }
}

fn bounded_payload(r#type: String, data: serde_json::Value) -> ValuePayload {
    ValuePayload {
        r#type,
        data,
        truncated: None,
        count: None,
    }
}

/// The declared spelling for role-typed vectors: `color3f`/`color3d` (and
/// `color4f`/`color4d`) instead of the generic vec family.
fn vec_family(declared: Option<&ValueTypeName>, generic: &str) -> String {
    match declared {
        Some(name) if name.role() == Some(sdf::Role::Color) => name
            .scalar_type()
            .unwrap_or_else(|| name.clone())
            .as_str()
            .to_string(),
        _ => generic.to_string(),
    }
}

fn vec3_json(x: f64, y: f64, z: f64) -> serde_json::Value {
    serde_json::json!([x, y, z])
}

/// Pure USD value -> JSON tagged-union serializer. `declared` is the
/// attribute's declared type name, used only to distinguish role-typed
/// spellings (color3f/color3d) from the generic vector family; pass `None`
/// when no declaration exists (metadata, fallbacks without a schema).
pub fn serialize_payload(declared: Option<&ValueTypeName>, value: &Value) -> ValuePayload {
    let known: Option<(String, serde_json::Value)> = match value {
        Value::None | Value::ValueBlock => return unauthored(),
        Value::Bool(v) => Some(("bool".into(), serde_json::json!(v))),
        Value::BoolVec(v) => {
            return array_payload("bool_array".into(), v, |x| serde_json::json!(x))
        }
        Value::Uchar(v) => Some(("uchar".into(), serde_json::json!(v))),
        Value::UcharVec(v) => {
            return array_payload("uchar_array".into(), v, |x| serde_json::json!(x))
        }
        Value::Int(v) => Some(("int".into(), serde_json::json!(v))),
        Value::IntVec(v) => return array_payload("int_array".into(), v, |x| serde_json::json!(x)),
        Value::Uint(v) => Some(("uint".into(), serde_json::json!(v))),
        Value::UintVec(v) => {
            return array_payload("uint_array".into(), v, |x| serde_json::json!(x))
        }
        Value::Int64(v) => Some(("int64".into(), serde_json::json!(v))),
        Value::Int64Vec(v) => {
            return array_payload("int64_array".into(), v, |x| serde_json::json!(x))
        }
        Value::Uint64(v) => Some(("uint64".into(), serde_json::json!(v))),
        Value::Uint64Vec(v) => {
            return array_payload("uint64_array".into(), v, |x| serde_json::json!(x))
        }
        Value::Half(v) => Some(("half".into(), serde_json::json!(v.to_f32()))),
        Value::HalfVec(v) => {
            return array_payload("half_array".into(), v, |h| serde_json::json!(h.to_f32()))
        }
        Value::Float(v) => Some(("float".into(), serde_json::json!(v))),
        Value::FloatVec(v) => {
            return array_payload("float_array".into(), v, |x| serde_json::json!(x))
        }
        Value::Double(v) => Some(("double".into(), serde_json::json!(v))),
        Value::DoubleVec(v) => {
            return array_payload("double_array".into(), v, |x| serde_json::json!(x))
        }
        Value::TimeCode(v) => Some(("timecode".into(), serde_json::json!(v.value()))),
        Value::TimeCodeVec(v) => {
            return array_payload("timecode_array".into(), v, |t| serde_json::json!(t.value()))
        }
        Value::String(v) => Some(("string".into(), serde_json::json!(v))),
        Value::StringVec(v) => {
            return array_payload("string_array".into(), v, |x| serde_json::json!(x))
        }
        Value::Token(v) => Some(("token".into(), serde_json::json!(v.as_str()))),
        Value::TokenVec(v) => {
            return array_payload("token_array".into(), v, |t| serde_json::json!(t.as_str()))
        }
        Value::AssetPath(v) => Some(("assetpath".into(), serde_json::json!(v.authored_path))),
        Value::AssetPathVec(v) => {
            return array_payload("assetpath_array".into(), v, |a| {
                serde_json::json!(&a.authored_path)
            })
        }
        Value::Quath(q) => Some((
            "quath".into(),
            serde_json::json!([q.w.to_f32(), q.x.to_f32(), q.y.to_f32(), q.z.to_f32()]),
        )),
        Value::Quatf(q) => Some(("quatf".into(), serde_json::json!([q.w, q.x, q.y, q.z]))),
        Value::Quatd(q) => Some(("quatd".into(), serde_json::json!([q.w, q.x, q.y, q.z]))),
        Value::QuathVec(v) => {
            return array_payload("quath_array".into(), v, |q| {
                serde_json::json!([q.w.to_f32(), q.x.to_f32(), q.y.to_f32(), q.z.to_f32()])
            })
        }
        Value::QuatfVec(v) => {
            return array_payload("quatf_array".into(), v, |q| {
                serde_json::json!([q.w, q.x, q.y, q.z])
            })
        }
        Value::QuatdVec(v) => {
            return array_payload("quatd_array".into(), v, |q| {
                serde_json::json!([q.w, q.x, q.y, q.z])
            })
        }
        Value::Vec2h(v) => Some((
            vec_family(declared, "vec2h"),
            serde_json::json!([v.x.to_f32(), v.y.to_f32()]),
        )),
        Value::Vec2f(v) => Some((vec_family(declared, "vec2f"), serde_json::json!([v.x, v.y]))),
        Value::Vec2d(v) => Some((vec_family(declared, "vec2d"), serde_json::json!([v.x, v.y]))),
        Value::Vec2i(v) => Some((vec_family(declared, "vec2i"), serde_json::json!([v.x, v.y]))),
        Value::Vec3h(v) => Some((
            vec_family(declared, "vec3h"),
            vec3_json(
                v.x.to_f32() as f64,
                v.y.to_f32() as f64,
                v.z.to_f32() as f64,
            ),
        )),
        Value::Vec3f(v) => Some((
            vec_family(declared, "vec3f"),
            vec3_json(v.x as f64, v.y as f64, v.z as f64),
        )),
        Value::Vec3d(v) => Some((vec_family(declared, "vec3d"), vec3_json(v.x, v.y, v.z))),
        Value::Vec3i(v) => Some((
            vec_family(declared, "vec3i"),
            serde_json::json!([v.x, v.y, v.z]),
        )),
        Value::Vec4h(v) => Some((
            vec_family(declared, "vec4h"),
            serde_json::json!([v.x.to_f32(), v.y.to_f32(), v.z.to_f32(), v.w.to_f32()]),
        )),
        Value::Vec4f(v) => Some((
            vec_family(declared, "vec4f"),
            serde_json::json!([v.x, v.y, v.z, v.w]),
        )),
        Value::Vec4d(v) => Some((
            vec_family(declared, "vec4d"),
            serde_json::json!([v.x, v.y, v.z, v.w]),
        )),
        Value::Vec4i(v) => Some((
            vec_family(declared, "vec4i"),
            serde_json::json!([v.x, v.y, v.z, v.w]),
        )),
        Value::Vec2hVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec2h")), v, |v| {
                serde_json::json!([v.x.to_f32(), v.y.to_f32()])
            })
        }
        Value::Vec2fVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec2f")), v, |v| {
                serde_json::json!([v.x, v.y])
            })
        }
        Value::Vec2dVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec2d")), v, |v| {
                serde_json::json!([v.x, v.y])
            })
        }
        Value::Vec2iVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec2i")), v, |v| {
                serde_json::json!([v.x, v.y])
            })
        }
        Value::Vec3hVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec3h")), v, |v| {
                serde_json::json!([v.x.to_f32(), v.y.to_f32(), v.z.to_f32()])
            })
        }
        Value::Vec3fVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec3f")), v, |v| {
                serde_json::json!([v.x as f64, v.y as f64, v.z as f64])
            })
        }
        Value::Vec3dVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec3d")), v, |v| {
                serde_json::json!([v.x, v.y, v.z])
            })
        }
        Value::Vec3iVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec3i")), v, |v| {
                serde_json::json!([v.x, v.y, v.z])
            })
        }
        Value::Vec4hVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec4h")), v, |v| {
                serde_json::json!([v.x.to_f32(), v.y.to_f32(), v.z.to_f32(), v.w.to_f32()])
            })
        }
        Value::Vec4fVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec4f")), v, |v| {
                serde_json::json!([v.x as f64, v.y as f64, v.z as f64, v.w as f64])
            })
        }
        Value::Vec4dVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec4d")), v, |v| {
                serde_json::json!([v.x, v.y, v.z, v.w])
            })
        }
        Value::Vec4iVec(v) => {
            return array_payload(format!("{}_array", vec_family(declared, "vec4i")), v, |v| {
                serde_json::json!([v.x, v.y, v.z, v.w])
            })
        }
        Value::Matrix2d(m) => Some(("matrix2d".into(), serde_json::json!(m.0))),
        Value::Matrix3d(m) => Some(("matrix3d".into(), serde_json::json!(m.0))),
        Value::Matrix4d(m) => Some(("matrix4d".into(), serde_json::json!(m.0))),
        Value::Matrix2dVec(v) => {
            return array_payload("matrix2d_array".into(), v, |m| serde_json::json!(m.0))
        }
        Value::Matrix3dVec(v) => {
            return array_payload("matrix3d_array".into(), v, |m| serde_json::json!(m.0))
        }
        Value::Matrix4dVec(v) => {
            return array_payload("matrix4d_array".into(), v, |m| serde_json::json!(m.0))
        }
        Value::Path(v) => Some(("path".into(), serde_json::json!(v.to_string()))),
        Value::PathVec(v) => {
            return array_payload("path_array".into(), v, |p| serde_json::json!(p.to_string()))
        }
        Value::Dictionary(values) | Value::UnregisteredDictionary(values) => Some((
            "dict".into(),
            serde_json::Value::Object(
                values
                    .iter()
                    .map(|(key, value)| {
                        (key.clone(), nested_payload(serialize_payload(None, value)))
                    })
                    .collect(),
            ),
        )),
        _ => None,
    };
    match known {
        Some((r#type, data)) => bounded_payload(r#type, data),
        // Exotic values (list ops, payloads, expressions) and unregistered
        // spellings degrade to a readable string representation
        // instead of failing the whole details payload.
        None => ValuePayload {
            r#type: "unsupported".to_string(),
            data: serde_json::Value::String(string_repr(value)),
            truncated: None,
            count: None,
        },
    }
}

/// The payload's number for the floating families: any JSON number that
/// `as_f64` accepts (half rounding happens at the f16 conversion).
fn payload_number(payload: &ValuePayload) -> Result<f64, String> {
    payload
        .data
        .as_f64()
        .ok_or_else(|| format!("{} value is not a number", payload.r#type))
}

/// The payload's whole (integer) number as i64, refusing anything that does
/// not round-trip: floats, fractions, and integers beyond i64.
fn payload_whole(payload: &ValuePayload) -> Result<i64, String> {
    payload.data.as_i64().ok_or_else(|| {
        format!(
            "{} value is not a whole number in i64 range: {}",
            payload.r#type, payload.data
        )
    })
}

/// `payload_whole` bounded to `[min, max]`: out-of-range values are refused
/// instead of wrapping into the target integer family.
fn whole_in_range(payload: &ValuePayload, min: i64, max: i64) -> Result<i64, String> {
    let value = payload_whole(payload)?;
    if value < min || value > max {
        return Err(format!(
            "{} value {} is out of range {}-{}",
            payload.r#type, value, min, max
        ));
    }
    Ok(value)
}

const F16_MAX_ABS: f64 = 65504.0;

/// `payload_number` bounded to `[-max_abs, max_abs]`: out-of-range and
/// non-finite values are refused instead of becoming `inf` on the cast.
fn checked_f32(payload: &ValuePayload, value: f64, max_abs: f64) -> Result<f32, String> {
    if !value.is_finite() || value.abs() > max_abs {
        return Err(format!(
            "{} value {} is out of range {}-{}",
            payload.r#type, value, -max_abs, max_abs
        ));
    }
    Ok(value as f32)
}

fn payload_string(payload: &ValuePayload) -> Result<String, String> {
    payload
        .data
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("{} value is not a string", payload.r#type))
}

fn as_bool(payload: &ValuePayload) -> Result<bool, String> {
    payload
        .data
        .as_bool()
        .ok_or_else(|| format!("{} value is not a boolean", payload.r#type))
}

/// Reverse of `serialize_payload`: a ValuePayload back into a `vt::Value`.
/// Only the scalar families the inspector can edit convert — bool, the
/// integer and floating scalars (incl. half and timecode), string, token,
/// assetpath — plus the vec3 and token-array families the transform
/// gizmo authors (float3/double3 accept both the declared USD spelling and
/// the serializer's generic vec3f/vec3d), the half3/vec3h family, and the
/// matrix4d and quatf/quatd/quath families the gizmo authors for matrix and
/// orient transforms. Every other family (dicts, path arrays) is a
/// readable "not editable yet" error: better a clear refusal than a
/// silent wrong-kind authoring.
pub fn value_payload_to_sdf(payload: &ValuePayload) -> Result<Value, String> {
    let not_editable = || format!("type not editable yet: {}", payload.r#type);
    Ok(match payload.r#type.as_str() {
        "bool" => Value::Bool(as_bool(payload)?),
        "uchar" => Value::Uchar(whole_in_range(payload, 0, u8::MAX as i64)? as u8),
        "int" => Value::Int(whole_in_range(payload, i32::MIN as i64, i32::MAX as i64)? as i32),
        "uint" => Value::Uint(whole_in_range(payload, 0, u32::MAX as i64)? as u32),
        "int64" => Value::Int64(whole_in_range(payload, i64::MIN, i64::MAX)?),
        // u64 exceeds i64, so this family reads the JSON number exactly as
        // unsigned; negatives and fractions refuse.
        "uint64" => {
            let value = payload.data.as_u64().ok_or_else(|| {
                format!(
                    "uint64 value is not a whole number in u64 range: {}",
                    payload.data
                )
            })?;
            Value::Uint64(value)
        }
        "half" => Value::Half(gf::f16::from_f32(checked_f32(
            payload,
            payload_number(payload)?,
            F16_MAX_ABS,
        )?)),
        "float" => Value::Float(checked_f32(
            payload,
            payload_number(payload)?,
            f32::MAX as f64,
        )?),
        "double" => Value::Double(payload_number(payload)?),
        "timecode" => Value::TimeCode(sdf::TimeCode(payload_number(payload)?)),
        "string" => Value::String(payload_string(payload)?),
        "token" => Value::Token(payload_string(payload)?.into()),
        "assetpath" => Value::AssetPath(AssetPath::new(payload_string(payload)?)),
        // Exactly one [r, g, b] element — the constant color the appearance
        // editors author. The crate has no color-specific Value variant:
        // every float3-family array (color3f[], float3[], vec3f[]) is
        // `Value::Vec3fVec` and the role lives in the declared type name,
        // which the authoring call site validates. Longer (or wrong-length)
        // payloads keep the not-editable refusal.
        "color3f_array" | "float3_array" | "vec3f_array" => {
            Value::Vec3fVec(vec![payload_single_color_element(payload)?])
        }
        "float3" | "vec3f" => {
            let (x, y, z) = payload_vec3(payload)?;
            Value::Vec3f(gf::Vec3f {
                x: checked_f32(payload, x, f32::MAX as f64)?,
                y: checked_f32(payload, y, f32::MAX as f64)?,
                z: checked_f32(payload, z, f32::MAX as f64)?,
            })
        }
        "double3" | "vec3d" => {
            let (x, y, z) = payload_vec3(payload)?;
            Value::Vec3d(gf::Vec3d { x, y, z })
        }
        "half3" | "vec3h" => {
            let (x, y, z) = payload_vec3(payload)?;
            Value::Vec3h(gf::vec3h(
                gf::f16::from_f32(checked_f32(payload, x, F16_MAX_ABS)?),
                gf::f16::from_f32(checked_f32(payload, y, F16_MAX_ABS)?),
                gf::f16::from_f32(checked_f32(payload, z, F16_MAX_ABS)?),
            ))
        }
        "matrix4d" => Value::Matrix4d(gf::Mat4d(payload_mat4d16(payload)?)),
        "quatf" => {
            let [w, x, y, z] = payload_quat4(payload)?;
            Value::Quatf(gf::Quatf {
                w: checked_f32(payload, w, f32::MAX as f64)?,
                x: checked_f32(payload, x, f32::MAX as f64)?,
                y: checked_f32(payload, y, f32::MAX as f64)?,
                z: checked_f32(payload, z, f32::MAX as f64)?,
            })
        }
        "quatd" => {
            let [w, x, y, z] = payload_quat4(payload)?;
            Value::Quatd(gf::Quatd { w, x, y, z })
        }
        "quath" => {
            let [w, x, y, z] = payload_quat4(payload)?;
            Value::Quath(gf::Quath {
                w: gf::f16::from_f32(checked_f32(payload, w, F16_MAX_ABS)?),
                x: gf::f16::from_f32(checked_f32(payload, x, F16_MAX_ABS)?),
                y: gf::f16::from_f32(checked_f32(payload, y, F16_MAX_ABS)?),
                z: gf::f16::from_f32(checked_f32(payload, z, F16_MAX_ABS)?),
            })
        }
        "token_array" => Value::TokenVec(
            payload
                .data
                .as_array()
                .ok_or_else(|| format!("token_array value is not a list: {}", payload.data))?
                .iter()
                .map(|item| {
                    item.as_str()
                        .ok_or_else(|| format!("token_array entry is not a string: {}", item))
                        .map(|token| token.to_owned().into())
                })
                .collect::<Result<Vec<_>, String>>()?,
        ),
        _ => return Err(not_editable()),
    })
}

/// The single [r, g, b] element an editable color array carries.
fn payload_single_color_element(payload: &ValuePayload) -> Result<gf::Vec3f, String> {
    let single = match payload.data.as_array().map(Vec::as_slice) {
        Some([single]) => single,
        // Wrong length (longer arrays included) keeps the refusal uniform
        // with the families that have no editor yet.
        _ => {
            return Err(format!(
                "type not editable yet: {} (needs exactly 1 color element)",
                payload.r#type
            ))
        }
    };
    let triple = single
        .as_array()
        .ok_or_else(|| format!("{} element is not an [r, g, b] list", payload.r#type))?;
    if triple.len() != 3 {
        return Err(format!(
            "{} element needs exactly 3 components, got {}",
            payload.r#type,
            triple.len()
        ));
    }
    let mut out = [0.0_f32; 3];
    for (index, item) in triple.iter().enumerate() {
        let component = item
            .as_f64()
            .ok_or_else(|| format!("{} component {} is not a number", payload.r#type, index))?;
        out[index] = checked_f32(payload, component, f32::MAX as f64)?;
    }
    Ok(gf::Vec3f {
        x: out[0],
        y: out[1],
        z: out[2],
    })
}

/// The payload's [x, y, z] numbers (vec3 families).
fn payload_vec3(payload: &ValuePayload) -> Result<(f64, f64, f64), String> {
    let items = payload
        .data
        .as_array()
        .ok_or_else(|| format!("{} value is not a [x, y, z] list", payload.r#type))?;
    if items.len() != 3 {
        return Err(format!(
            "{} value needs exactly 3 components, got {}",
            payload.r#type,
            items.len()
        ));
    }
    let mut out = [0.0; 3];
    for (index, item) in items.iter().enumerate() {
        out[index] = item
            .as_f64()
            .ok_or_else(|| format!("{} component {} is not a number", payload.r#type, index))?;
    }
    Ok((out[0], out[1], out[2]))
}

/// The payload's [w, x, y, z] quaternion numbers (quat families).
fn payload_quat4(payload: &ValuePayload) -> Result<[f64; 4], String> {
    let items = payload
        .data
        .as_array()
        .ok_or_else(|| format!("{} value must be 4 finite numbers", payload.r#type))?;
    if items.len() != 4 {
        return Err(format!("{} value must be 4 finite numbers", payload.r#type));
    }
    let mut out = [0.0; 4];
    for (index, item) in items.iter().enumerate() {
        let value = item
            .as_f64()
            .filter(|v| v.is_finite())
            .ok_or_else(|| format!("{} value must be 4 finite numbers", payload.r#type))?;
        out[index] = value;
    }
    Ok(out)
}

/// The payload's 16 row-major matrix numbers (matrix4d family).
fn payload_mat4d16(payload: &ValuePayload) -> Result<[f64; 16], String> {
    let items = payload
        .data
        .as_array()
        .ok_or_else(|| format!("{} value must be 16 finite numbers", payload.r#type))?;
    if items.len() != 16 {
        return Err(format!(
            "{} value must be 16 finite numbers",
            payload.r#type
        ));
    }
    let mut out = [0.0; 16];
    for (index, item) in items.iter().enumerate() {
        let value = item
            .as_f64()
            .filter(|v| v.is_finite())
            .ok_or_else(|| format!("{} value must be 16 finite numbers", payload.r#type))?;
        out[index] = value;
    }
    Ok(out)
}

fn string_repr(value: &Value) -> String {
    match value {
        Value::UnregisteredValue(repr) => repr.clone(),
        other => format!("{:?}", other),
    }
}

fn list_op_items<T: Default + Clone + PartialEq + std::hash::Hash>(op: &ListOp<T>) -> Vec<T> {
    let mut items = Vec::new();
    if op.is_explicit() {
        items.extend(op.explicit_items().iter().cloned());
    } else {
        items.extend(op.prepended_items().iter().cloned());
        items.extend(op.added_items().iter().cloned());
        items.extend(op.appended_items().iter().cloned());
    }
    let deleted = op.deleted_items();
    items.retain(|item| !deleted.contains(item));
    items
}

fn push_unique(arcs: &mut Vec<String>, arc: String) {
    if !arcs.contains(&arc) {
        arcs.push(arc);
    }
}

fn err(error: impl fmt::Display) -> String {
    format!("failed to compose prim details: {}", error)
}

const PRIM_METADATA_FIELDS: &[&str] = &[
    "documentation",
    "customData",
    "assetInfo",
    "hidden",
    "active",
    "instanceable",
    "apiSchemas",
];

/// Logs `label` with the elapsed time when `USDBEE_PERF` is set: the read
/// paths in this module are the ones that stall the UI, so measuring them
/// should not need a rebuild.
pub(crate) fn perf_mark(label: &str, start: std::time::Instant) {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    if *ENABLED.get_or_init(|| std::env::var_os("USDBEE_PERF").is_some()) {
        log::debug!(target: "usdbee::perf",
            "[perf] {label} {:.2} ms",
            start.elapsed().as_secs_f64() * 1000.0
        );
    }
}

/// Pure details serializer, mirroring `serialize_tree`: reads one prim's
/// composed state at `time` (`None` = default time, not a time sample).
/// Fails only on composition errors; unknown value kinds never fail.
pub fn serialize_details(
    stage: &Stage,
    path: &str,
    time: Option<f64>,
) -> Result<PrimDetails, String> {
    let prim_path =
        sdf::try_into_path(path).map_err(|e| format!("invalid prim path '{}': {}", path, e))?;
    let prim = stage.prim(prim_path).map_err(err)?;
    if !prim.is_valid().map_err(err)? {
        return Err(format!("prim not found: {}", path));
    }

    let attributes_start = std::time::Instant::now();
    let attributes = prim
        .attributes()
        .map_err(err)?
        .iter()
        .map(|attribute| attribute_info(attribute, time))
        .collect::<Result<Vec<_>, String>>()?;
    perf_mark("details.attributes", attributes_start);

    // A metadata field the schema registry cannot decode is skipped, not
    // fatal: the inspector still shows everything else.
    let metadata_start = std::time::Instant::now();
    let metadata = PRIM_METADATA_FIELDS
        .iter()
        .filter_map(|key| {
            prim.metadata::<Value>(key)
                .ok()
                .flatten()
                .map(|value| (key.to_string(), serialize_payload(None, &value)))
        })
        .collect();

    perf_mark("details.metadata", metadata_start);
    let instance_of = prim
        .prototype()
        .map_err(err)?
        .map(|prototype| prototype.to_string());

    Ok(PrimDetails {
        path: prim.path().to_string(),
        type_name: prim
            .type_name()
            .map_err(err)?
            .map(|token| token.to_string())
            .unwrap_or_default(),
        kind: prim
            .kind()
            .map_err(err)?
            .map(|token| token.to_string())
            .unwrap_or_default(),
        is_active: prim.is_active().map_err(err)?,
        is_instance: prim.is_instance().map_err(err)?,
        is_instance_proxy: prim.is_instance_proxy().map_err(err)?,
        is_abstract: prim.is_abstract().map_err(err)?,
        instance_of,
        attributes,
        metadata,
        variant_sets: {
            let start = std::time::Instant::now();
            let sets = variant_sets(&prim)?;
            perf_mark("details.variant_sets", start);
            sets
        },
        composition_arcs: {
            let start = std::time::Instant::now();
            let arcs = composition_arcs(stage, &prim);
            perf_mark("details.composition_arcs", start);
            arcs
        },
        local_transform: local_transform(&prim, time)?.map(|matrix| matrix.0),
        world_transform: {
            let start = std::time::Instant::now();
            let world = world_transform(&prim, time)?;
            perf_mark("details.world_transform", start);
            world
        },
    })
}

fn attribute_info(attribute: &Attribute, time: Option<f64>) -> Result<AttributeInfo, String> {
    let declared = attribute.type_name().map_err(err)?;
    let variability = match attribute.variability().map_err(err)? {
        Some(sdf::Variability::Uniform) => "uniform".to_string(),
        _ => "varying".to_string(),
    };
    // Resolves the composed value at `time`, schema fallback included:
    // an attribute nothing authored and no schema declares resolves to
    // None, which reads back as `unauthored`.
    let value = match attribute
        .value_at::<Value>(time.map(TimeCode::new))
        .map_err(err)?
    {
        Some(value) => serialize_payload(declared.as_ref(), &value),
        None => unauthored(),
    };
    Ok(AttributeInfo {
        name: attribute.name().to_string(),
        type_name: declared
            .map(|name| name.as_str().to_string())
            .unwrap_or_default(),
        variability,
        authored: attribute.has_authored_value().map_err(err)?,
        value,
    })
}

pub(crate) fn variant_sets(prim: &Prim) -> Result<Vec<VariantSetInfo>, String> {
    // The composed variant API answers what pxr's `UsdVariantSets`
    // answers: set names in composed order, each set's options and the
    // selection composition made for it. A set whose layer authors only
    // variant specs and no `variantSetNames` entry is invisible here, as it
    // is to pxr.
    let sets = prim.variant_sets();
    sets.names()
        .map_err(err)?
        .into_iter()
        .map(|name| {
            let set = sets.get(name.clone());
            Ok(VariantSetInfo {
                authored_selection: set.selection().map_err(err)?,
                options: set.names().map_err(err)?,
                name,
            })
        })
        .collect()
}

/// Every composed prim carrying at least one variant set, sorted by path.
/// A stage with no variants returns an empty vec. Per-prim errors propagate
/// instead of dropping entries. The walk follows composed children like
/// `serialize_tree`: abstract and undefined prims are skipped, instance prims
/// are recorded but not descended into, and instance proxies are skipped.
pub fn stage_variant_sets(stage: &Stage) -> Result<Vec<PrimVariantSets>, String> {
    fn walk(prim: &Prim, entries: &mut Vec<PrimVariantSets>) -> Result<(), String> {
        for child in crate::stage::visible_children(prim)? {
            if child.is_instance_proxy().map_err(err)? {
                continue;
            }
            let sets = variant_sets(&child)?;
            if !sets.is_empty() {
                entries.push(PrimVariantSets {
                    path: child.path().to_string(),
                    sets,
                });
            }
            if !child.is_instance().map_err(err)? {
                walk(&child, entries)?;
            }
        }
        Ok(())
    }

    let root = stage.prim(sdf::Path::abs_root()).map_err(err)?;
    let mut entries = Vec::new();
    walk(&root, &mut entries)?;
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

/// Human-readable composition arc summaries, read from the composed list-op
/// metadata fields: `references: @asset.usda@</Prim>`, `payload: ...`,
/// `inherits: </Class>`, `specializes: </Class>`. Variant selections have
/// their own `variant_sets` section and are not repeated here.
fn composition_arcs(stage: &Stage, prim: &Prim) -> Vec<String> {
    let mut arcs = Vec::new();
    let path = prim.path().clone();

    if let Ok(Some(Value::ReferenceListOp(op))) = stage.field::<Value>(path.clone(), "references") {
        for reference in list_op_items(&op) {
            push_unique(
                &mut arcs,
                format!(
                    "references: @{}@{}",
                    reference.asset_path, reference.prim_path
                ),
            );
        }
    }
    if let Ok(Some(Value::PayloadListOp(op))) = stage.field::<Value>(path.clone(), "payload") {
        for payload in list_op_items(&op) {
            push_unique(
                &mut arcs,
                format!("payload: @{}@{}", payload.asset_path, payload.prim_path),
            );
        }
    }
    for (field, label) in [("inheritPaths", "inherits"), ("specializes", "specializes")] {
        if let Ok(Some(Value::PathListOp(op))) = stage.field::<Value>(path.clone(), field) {
            for inherited in list_op_items(&op) {
                push_unique(&mut arcs, format!("{}: {}", label, inherited));
            }
        }
    }
    arcs
}

/// The prim's local transform from its `xformOpOrder` at `time`
/// (`None` = default time). The identity when the prim authors no
/// xformOpOrder (a plain prim is at the origin, so it stays editable);
/// `None` when an op cannot be evaluated (no data beats wrong data).
///
/// The op matrices are openusd-schemas' (`XformOpKind::matrix`, every kind and
/// both precisions); only what that call folds into the identity silently
/// stays here: the order's `!inverted!` spelling, an op naming no attribute,
/// an op with no value at `time` and a singular inverted `transform`.
pub fn local_transform(prim: &Prim, time: Option<f64>) -> Result<Option<gf::Mat4d>, String> {
    XformQuery::new(prim).local_transform(time)
}

/// One prim's `xformOpOrder` as crate ops, so later time codes reuse each
/// op's resolved value source (`AttributeQuery`) — the difference between
/// ~116 ms and a few ms for the first pass over a long clip in dev. The memo
/// re-resolves its values when the prim's revision moves, but each stack's
/// per-op declaration checks are built once: the owner clears its query map on
/// every committed edit so a declared-type change without an order change is
/// seen.
pub(crate) struct XformQuery {
    prim: Prim,
    order: AttributeQuery,
    /// Whether `order` can vary with time, learned once a stack is cached.
    order_may_vary: Option<bool>,
    stack: Option<Stack>,
}

/// The order resolved into crate ops.
struct Stack {
    /// The `xformOpOrder` the ops were built from, so an edit is seen.
    order: Vec<Token>,
    /// Whether the order was read at the default time.
    built_at_default: bool,
    ops: Vec<StackOp>,
    resets: bool,
    /// An order entry naming no attribute on the prim.
    dangling: Option<String>,
}

/// One op of the stack with its declaration check done at build time.
struct StackOp {
    op: XformOp,
    /// Whether the declared value type fits the op's kind and precision.
    holds: bool,
}

impl XformQuery {
    pub(crate) fn new(prim: &Prim) -> Self {
        Self {
            prim: prim.clone(),
            order: prim.attribute("xformOpOrder").query(),
            order_may_vary: None,
            stack: None,
        }
    }

    /// The local transform through the cached ops; same contract as
    /// [`local_transform`].
    pub(crate) fn local_transform(
        &mut self,
        time: Option<f64>,
    ) -> Result<Option<gf::Mat4d>, String> {
        let at = time.map(TimeCode::new);
        let stack = resolve_stack(
            &self.prim,
            &self.order,
            &mut self.order_may_vary,
            &mut self.stack,
            time,
        )?;
        if let Some(name) = &stack.dangling {
            log::warn!(
                "{}",
                xform_warning(name, &self.prim.path().to_string(), "names no attribute")
            );
            return Ok(None);
        }
        let mut acc = gf::Mat4d::IDENTITY;
        for StackOp { op, holds } in &stack.ops {
            let Some(kind) = op.kind() else {
                log::warn!(
                    "{}",
                    xform_warning(op.name(), &self.prim.path().to_string(), "is not supported")
                );
                return Ok(None);
            };
            if !*holds {
                log::warn!(
                    "{}",
                    xform_warning(op.name(), &self.prim.path().to_string(), "is not supported")
                );
                return Ok(None);
            }
            let Some(value) = op.query().get_at::<Value>(at).map_err(err)? else {
                log::warn!(
                    "{}",
                    xform_warning(
                        op.name(),
                        &self.prim.path().to_string(),
                        "has no value at the requested time"
                    )
                );
                return Ok(None);
            };
            // Row-vector convention: each op in xformOpOrder pre-multiplies the
            // accumulator, so the first listed op applies last.
            let Some(matrix) = kind.matrix(value, op.is_inverse()) else {
                log::warn!(
                    "{}",
                    xform_warning(
                        op.name(),
                        &self.prim.path().to_string(),
                        "is singular and cannot be inverted"
                    )
                );
                return Ok(None);
            };
            acc = matrix * acc;
        }
        Ok(Some(acc))
    }

    /// Whether the prim's `xformOpOrder` contains `!resetXformStack!`.
    pub(crate) fn resets_xform_stack(&mut self, time: Option<f64>) -> Result<bool, String> {
        Ok(self.stack(time)?.resets)
    }

    /// The order read at `time` and resolved into crate ops.
    fn stack(&mut self, time: Option<f64>) -> Result<&Stack, String> {
        resolve_stack(
            &self.prim,
            &self.order,
            &mut self.order_may_vary,
            &mut self.stack,
            time,
        )
    }
}

/// The order read at `time` and resolved into crate ops. A non-time-varying
/// order cannot change without an edit, and every edit clears the owner's
/// query map, so a cached stack built in the same time mode with no dangling
/// entry is returned without reading the order again.
fn resolve_stack<'a>(
    prim: &Prim,
    order_query: &AttributeQuery,
    order_may_vary: &mut Option<bool>,
    slot: &'a mut Option<Stack>,
    time: Option<f64>,
) -> Result<&'a Stack, String> {
    let reuse = match slot.as_ref() {
        Some(stack) => {
            let may_vary = match *order_may_vary {
                Some(value) => value,
                None => {
                    let value = order_query.might_be_time_varying().map_err(err)?;
                    *order_may_vary = Some(value);
                    value
                }
            };
            !may_vary && stack.built_at_default == time.is_none() && stack.dangling.is_none()
        }
        None => false,
    };
    if !reuse {
        let order = match order_query
            .get_at::<Value>(time.map(TimeCode::new))
            .map_err(err)?
        {
            Some(Value::TokenVec(order)) => order,
            _ => Vec::new(),
        };
        let built_at_default = time.is_none();
        let stale = match slot.as_ref() {
            Some(stack) => {
                stack.order != order
                    || stack.built_at_default != built_at_default
                    || gained_attribute(prim, stack)?
            }
            None => true,
        };
        if stale {
            *slot = Some(build_stack(prim, order, built_at_default)?);
        }
    }
    slot.as_ref()
        .ok_or_else(|| "xform stack cache was not built".to_string())
}

/// Whether an order entry that named no attribute now names one, so the ops
/// cached from that order are stale. Only the broken case pays for it.
fn gained_attribute(prim: &Prim, stack: &Stack) -> Result<bool, String> {
    match &stack.dangling {
        Some(name) => prim.attribute(name).is_defined().map_err(err),
        None => Ok(false),
    }
}

/// One `xformOpOrder` resolved into crate ops. `!resetXformStack!` discards the
/// entries before it, and an entry naming no attribute is remembered rather
/// than skipped: this module reports no transform instead of a partial one.
fn build_stack(prim: &Prim, order: Vec<Token>, built_at_default: bool) -> Result<Stack, String> {
    let mut ops = Vec::new();
    let mut resets = false;
    let mut dangling = None;
    for entry in &order {
        let entry = entry.as_str();
        if entry == "!resetXformStack!" {
            resets = true;
            ops.clear();
            dangling = None;
            continue;
        }
        let (name, inverse) = strip_inversion(entry);
        let attribute = prim.attribute(name);
        if !attribute.is_defined().map_err(err)? {
            dangling.get_or_insert_with(|| name.to_string());
            continue;
        }
        let op = XformOp::new(&attribute, inverse);
        // The crate answers a value of a type its kind does not take with the
        // identity (C++ errors instead); this module reports no transform, so
        // the declaration is checked once here, before the per-time reads.
        let holds = match op.kind() {
            Some(kind) => match (
                attribute.type_name().map_err(err)?,
                op.precision().map_err(err)?,
            ) {
                (Some(declared), Some(precision)) => kind.value_type(precision) == declared,
                _ => false,
            },
            None => false,
        };
        ops.push(StackOp { op, holds });
    }
    Ok(Stack {
        order,
        built_at_default,
        ops,
        resets,
        dangling,
    })
}

/// The op name split from the `!inverted!`/`!invert!` prefix the Maya pivot
/// pattern pairs around an op. The crate knows only `!invert!`, and assets
/// author both spellings, as `src/lib/render/xformOps.ts` also accepts.
fn strip_inversion(op: &str) -> (&str, bool) {
    match op
        .strip_prefix("!inverted!")
        .or_else(|| op.strip_prefix("!invert!"))
    {
        Some(op) => (op, true),
        None => (op, false),
    }
}

fn xform_warning(op: &str, path: &str, reason: &str) -> String {
    format!("xform op {op} on {path} {reason}; reporting no transform")
}

/// Whether the prim's `xformOpOrder` contains `!resetXformStack!`.
pub(crate) fn resets_xform_stack(prim: &Prim, time: Option<f64>) -> Result<bool, String> {
    XformQuery::new(prim).resets_xform_stack(time)
}

/// The prim's world transform: its local transform composed with every
/// ancestor's, stopping at a prim that resets the xform stack (it does not
/// inherit ancestor transforms). The identity when no prim in the chain authors
/// an xformOpOrder (a plain prim is still somewhere trustworthy in the world);
/// `None` when an op in the chain cannot be evaluated — the gizmo gate reads
/// that as a genuinely unsupported stack.
pub(crate) fn world_transform(prim: &Prim, time: Option<f64>) -> Result<Option<[f64; 16]>, String> {
    let mut acc = gf::Mat4d::IDENTITY;
    let mut current = Some(prim.clone());
    while let Some(ancestor) = current {
        current = ancestor.parent();
        let mut query = XformQuery::new(&ancestor);
        // Read the reset flag before the matrix: both come from the one order
        // read the query memoizes.
        let resets = query.resets_xform_stack(time)?;
        let Some(matrix) = query.local_transform(time)? else {
            // An unevaluable ancestor would make the composed world wrong.
            return Ok(None);
        };
        // Row-vector convention: the world chain is local times every parent
        // (`p * L_local * L_parent * ...`), so each ancestor multiplies on the
        // right as the walk climbs from the prim.
        acc = acc * matrix;
        if resets {
            break;
        }
    }
    Ok(Some(acc.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use openusd::gf;
    use openusd::sdf::{AssetPath, ValueTypeName};
    use serde_json::json;

    fn payload(declared: Option<&ValueTypeName>, value: &Value) -> ValuePayload {
        serialize_payload(declared, value)
    }

    fn scalar(name: &str) -> ValueTypeName {
        ValueTypeName::find(name).unwrap_or_else(|| panic!("{} is a registered type", name))
    }

    #[test]
    fn scalars_map_to_their_family() {
        assert_eq!(payload(None, &Value::Bool(true)).data, json!(true));
        assert_eq!(payload(None, &Value::Bool(true)).r#type, "bool");
        assert_eq!(payload(None, &Value::Int(-3)).r#type, "int");
        assert_eq!(payload(None, &Value::Int(-3)).data, json!(-3));
        assert_eq!(payload(None, &Value::Uint(3)).r#type, "uint");
        assert_eq!(payload(None, &Value::Int64(-4)).r#type, "int64");
        assert_eq!(payload(None, &Value::Uint64(4)).r#type, "uint64");
        assert_eq!(payload(None, &Value::Float(1.5)).r#type, "float");
        assert_eq!(payload(None, &Value::Float(1.5)).data, json!(1.5));
        assert_eq!(payload(None, &Value::Double(2.5)).r#type, "double");
        assert_eq!(payload(None, &Value::Uchar(9)).r#type, "uchar");
    }

    #[test]
    fn half_loses_no_information() {
        let payload = payload(Some(&scalar("half")), &Value::Half(gf::f16::from_f32(0.5)));
        assert_eq!(payload.r#type, "half");
        assert_eq!(payload.data, json!(0.5));
    }

    #[test]
    fn strings_tokens_and_assets() {
        assert_eq!(payload(None, &Value::String("hi".into())).r#type, "string");
        assert_eq!(payload(None, &Value::String("hi".into())).data, json!("hi"));
        let token = Value::Token("up".into());
        assert_eq!(payload(None, &token).r#type, "token");
        assert_eq!(payload(None, &token).data, json!("up"));
        let asset = Value::AssetPath(AssetPath::new("./asset.usda"));
        assert_eq!(payload(Some(&scalar("asset")), &asset).r#type, "assetpath");
        assert_eq!(
            payload(Some(&scalar("asset")), &asset).data,
            json!("./asset.usda")
        );
    }

    #[test]
    fn vectors_and_quaternions() {
        assert_eq!(
            payload(None, &Value::Vec2f(gf::Vec2f { x: 1.0, y: 2.0 })).r#type,
            "vec2f"
        );
        assert_eq!(
            payload(None, &Value::Vec2d(gf::Vec2d { x: 1.0, y: 2.0 })).data,
            json!([1.0, 2.0])
        );
        assert_eq!(
            payload(None, &Value::Vec3i(gf::Vec3i { x: 1, y: 2, z: 3 })).r#type,
            "vec3i"
        );
        assert_eq!(
            payload(None, &Value::Vec3i(gf::Vec3i { x: 1, y: 2, z: 3 })).data,
            json!([1, 2, 3])
        );
        assert_eq!(
            payload(None, &Value::Vec4f(gf::Vec4f::default())).r#type,
            "vec4f"
        );
        assert_eq!(
            payload(None, &Value::Vec4d(gf::Vec4d::default())).r#type,
            "vec4d"
        );
    }

    #[test]
    fn color_role_refines_the_vec_family() {
        let red = Value::Vec3f(gf::Vec3f {
            x: 1.0,
            y: 0.0,
            z: 0.0,
        });
        assert_eq!(payload(Some(&scalar("color3f")), &red).r#type, "color3f");
        assert_eq!(payload(None, &red).r#type, "vec3f");
        let dark = Value::Vec3d(gf::Vec3d {
            x: 0.1,
            y: 0.1,
            z: 0.1,
        });
        assert_eq!(payload(Some(&scalar("color3d")), &dark).r#type, "color3d");
    }

    #[test]
    fn quaternions_carry_w_first() {
        let quat = Value::Quatf(gf::Quatf {
            w: 1.0,
            x: 0.0,
            y: 0.0,
            z: 0.0,
        });
        let quat_payload = payload(None, &quat);
        assert_eq!(quat_payload.r#type, "quatf");
        assert_eq!(quat_payload.data, json!([1.0, 0.0, 0.0, 0.0]));
        let quatd = Value::Quatd(gf::Quatd {
            w: 0.0,
            x: 1.0,
            y: 0.0,
            z: 0.0,
        });
        assert_eq!(payload(None, &quatd).r#type, "quatd");
    }

    #[test]
    fn matrices_are_row_major() {
        let matrix = Value::Matrix4d(gf::Mat4d::translation([1.0, 2.0, 3.0]));
        let matrix_payload = payload(None, &matrix);
        assert_eq!(matrix_payload.r#type, "matrix4d");
        assert_eq!(matrix_payload.data.as_array().map(Vec::len), Some(16));
        assert_eq!(
            matrix_payload.data,
            json!(gf::Mat4d::translation([1.0, 2.0, 3.0]).0)
        );
    }

    #[test]
    fn arrays_append_the_array_suffix() {
        assert_eq!(
            payload(None, &Value::IntVec(vec![1, 2])).r#type,
            "int_array"
        );
        assert_eq!(
            payload(None, &Value::IntVec(vec![1, 2])).data,
            json!([1, 2])
        );
        assert_eq!(
            payload(None, &Value::FloatVec(vec![1.0])).r#type,
            "float_array"
        );
        assert_eq!(
            payload(
                Some(&scalar("color3f[]")),
                &Value::Vec3fVec(vec![gf::Vec3f {
                    x: 1.0,
                    y: 0.0,
                    z: 0.0
                }])
            )
            .r#type,
            "color3f_array"
        );
        let paths = Value::PathVec(vec!["/World/Ball".parse().unwrap()]);
        assert_eq!(payload(None, &paths).r#type, "path_array");
        assert_eq!(payload(None, &paths).data, json!(["/World/Ball"]));
        // A scalar path attribute (openusd 0.9 registers the value type)
        // carries its spelling as a plain string, like the array's elements.
        let path = Value::Path("/World/Ball".parse().unwrap());
        assert_eq!(payload(None, &path).r#type, "path");
        assert_eq!(payload(None, &path).data, json!("/World/Ball"));
    }

    #[test]
    fn large_arrays_are_bounded_and_report_their_total_count() {
        let values = Value::FloatVec((0..5000).map(|value| value as f32).collect());
        let payload = payload(None, &values);

        assert_eq!(payload.r#type, "float_array");
        assert_eq!(payload.data.as_array().map(Vec::len), Some(4096));
        assert_eq!(payload.truncated, Some(true));
        assert_eq!(payload.count, Some(5000));
        assert!(
            serde_json::to_string(&payload)
                .expect("payload serializes")
                .len()
                < 32_768
        );
    }

    #[test]
    fn bounded_array_json_caps_elements_and_reports_source_length() {
        let large: Vec<f32> = (0..5000).map(|value| value as f32).collect();
        let (data, count, truncated) = bounded_array_json(&large, |value| json!(value));
        assert_eq!(data.as_array().map(Vec::len), Some(4096));
        assert_eq!(count, Some(5000));
        assert_eq!(truncated, Some(true));

        let small: Vec<f32> = (0..10).map(|value| value as f32).collect();
        let (data, count, truncated) = bounded_array_json(&small, |value| json!(value));
        assert_eq!(data.as_array().map(Vec::len), Some(10));
        assert_eq!(count, None);
        assert_eq!(truncated, None);

        let payload = payload(None, &Value::FloatVec(small));
        assert_eq!(payload.data.as_array().map(Vec::len), Some(10));
        assert_eq!(payload.count, None);
        assert_eq!(payload.truncated, None);
    }

    #[test]
    fn float3_and_token_array_arms_share_bounded_shape() {
        let vector_payload = payload(
            Some(&scalar("float3[]")),
            &Value::Vec3fVec(vec![
                gf::Vec3f {
                    x: 1.0,
                    y: 2.0,
                    z: 3.0
                };
                5000
            ]),
        );
        let token_payload = payload(None, &Value::TokenVec(vec![Token::new("up"); 5000]));
        for (payload, expected_type) in [
            (&vector_payload, "vec3f_array"),
            (&token_payload, "token_array"),
        ] {
            assert_eq!(payload.r#type, expected_type);
            assert_eq!(payload.data.as_array().map(Vec::len), Some(4096));
            assert_eq!(payload.truncated, Some(true));
            assert_eq!(payload.count, Some(5000));
        }
        assert_eq!(vector_payload.data[0], json!([1.0, 2.0, 3.0]));
        assert_eq!(token_payload.data[0], json!("up"));

        let small_vector = payload(
            Some(&scalar("float3[]")),
            &Value::Vec3fVec(vec![gf::Vec3f {
                x: 1.0,
                y: 2.0,
                z: 3.0,
            }]),
        );
        let small_token = payload(None, &Value::TokenVec(vec![Token::new("up")]));
        assert_eq!(small_vector.truncated, small_token.truncated);
        assert_eq!(small_vector.count, small_token.count);
        assert_eq!(small_vector.truncated, None);
        assert_eq!(small_vector.count, None);
    }

    #[test]
    fn dictionaries_serialize_as_recursive_objects() {
        let dictionary = Value::Dictionary(
            [
                ("style".to_string(), Value::String("flat".into())),
                ("priority".to_string(), Value::Int(2)),
            ]
            .into_iter()
            .collect(),
        );
        let payload = payload(None, &dictionary);
        assert_eq!(payload.r#type, "dict");
        assert_eq!(
            payload.data,
            json!({
                "style": { "type": "string", "data": "flat" },
                "priority": { "type": "int", "data": 2 }
            })
        );
    }

    #[test]
    fn exotic_values_never_abort() {
        let payload = payload(None, &Value::UnregisteredValue("opaque".into()));
        assert_eq!(payload.r#type, "unsupported");
        assert_eq!(payload.data, json!("opaque"));
    }

    #[test]
    fn no_op_order_is_the_identity_local_and_the_parent_world() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/NoOps")
            .unwrap_or_else(|e| panic!("/World/NoOps resolvable: {e}"));
        assert_eq!(
            local_transform(&prim, None).unwrap(),
            Some(gf::Mat4d::IDENTITY)
        );
        assert_eq!(
            world_transform(&prim, None).unwrap(),
            Some(gf::Mat4d::translation([10.0, 0.0, 0.0]).0),
            "the world still composes the parent translate"
        );
    }

    #[test]
    fn world_composes_child_after_parent_in_row_vector_order() {
        let stage = xforms_stage();
        let world = |path: &str| {
            let prim = stage
                .prim(path)
                .unwrap_or_else(|e| panic!("{path} resolvable: {e}"));
            world_transform(&prim, None)
                .unwrap_or_else(|e| panic!("{path} evaluates: {e}"))
                .unwrap_or_else(|| panic!("{path} reports a world transform"))
        };

        // /World/Nested/Rotated: child rotateZ(90) under parent translate
        // (10,0,0), itself under /World's translate (10,0,0). p * Rz * T(20)
        // keeps the child origin at the parent's position (20,0,0).
        let rotated = world("/World/Nested/Rotated");
        assert_close(
            &[
                0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 20.0, 0.0, 0.0, 1.0,
            ],
            &rotated,
        );

        // /World/Scaled/Rotated: child rotateZ(90) under parent scale
        // (2,1,1), under /World's translate (10,0,0). p * Rz * S preserves
        // the parent's x scale before the child's rotation.
        let scaled = world("/World/Scaled/Rotated");
        assert_close(
            &[
                0.0, 1.0, 0.0, 0.0, -2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 10.0, 0.0, 0.0, 1.0,
            ],
            &scaled,
        );
    }

    #[test]
    fn reset_xform_stack_discards_earlier_ops_and_inheritance() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/Reset")
            .unwrap_or_else(|e| panic!("/World/Reset resolvable: {e}"));
        let local = local_transform(&prim, None)
            .unwrap()
            .expect("ops after the reset compose");
        assert_close(&gf::Mat4d::rotation_z(90.0_f64.to_radians()).0, &local.0);
        assert_eq!(
            world_transform(&prim, None).unwrap(),
            Some(local.0),
            "the reset stops the parent translate from composing"
        );
    }

    #[test]
    fn inverted_ops_match_both_marker_spellings() {
        let stage = xforms_stage();
        let expected = [
            0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 5.0, -5.0, 1.0, 1.0,
        ];
        let matrix = |path: &str| {
            let prim = stage
                .prim(path)
                .unwrap_or_else(|e| panic!("{path} resolvable: {e}"));
            local_transform(&prim, None)
                .unwrap_or_else(|e| panic!("{path} evaluates: {e}"))
                .unwrap_or_else(|| panic!("{path} reports a transform"))
        };
        for path in ["/World/MayaPivot", "/World/MayaPivotInvert"] {
            assert_close(&expected, &matrix(path).0);
        }
        assert_eq!(matrix("/World/MayaPivot"), matrix("/World/MayaPivotInvert"));
    }

    #[test]
    fn time_sampled_op_interpolates_and_has_no_value_at_default_time() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/SampledTranslate")
            .unwrap_or_else(|e| panic!("/World/SampledTranslate resolvable: {e}"));
        // Only samples are authored, so the default time has no value.
        assert!(local_transform(&prim, None).unwrap().is_none());
        assert_eq!(
            local_transform(&prim, Some(2.0)).unwrap(),
            Some(gf::Mat4d::translation([5.0, 0.0, 0.0]))
        );
        assert_eq!(
            local_transform(&prim, Some(3.0)).unwrap(),
            Some(gf::Mat4d::translation([10.0, 0.0, 0.0]))
        );
    }

    #[test]
    fn matrix_op_family_evaluates_the_authored_matrix() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/Matrix")
            .unwrap_or_else(|e| panic!("/World/Matrix resolvable: {e}"));
        assert_eq!(
            local_transform(&prim, None).unwrap(),
            Some(gf::Mat4d::translation([2.0, 3.0, 4.0]))
        );
    }

    #[test]
    fn single_axis_ops_evaluate_on_their_own_axis() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/SingleAxis")
            .unwrap_or_else(|e| panic!("/World/SingleAxis resolvable: {e}"));
        // Listed [translateX, scaleY]: the last listed op applies to a point
        // first, so the matrix is scale·translate in the row-vector order.
        let matrix = local_transform(&prim, None)
            .unwrap()
            .expect("single-axis ops evaluate");
        assert_close(
            &[
                1.0, 0.0, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 3.0, 0.0, 0.0, 1.0,
            ],
            &matrix.0,
        );
    }

    #[test]
    fn singular_inverted_transform_reports_no_transform() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/SingularInverse")
            .unwrap_or_else(|e| panic!("/World/SingularInverse resolvable: {e}"));
        assert!(local_transform(&prim, None).unwrap().is_none());
    }

    #[test]
    fn an_order_entry_that_gains_its_attribute_is_seen() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/Dangling")
            .unwrap_or_else(|e| panic!("/World/Dangling resolvable: {e}"));
        // The long-lived query stage.rs keeps per prim must not stay stuck on
        // an order entry whose attribute is authored later.
        let mut query = XformQuery::new(&prim);
        assert!(query.local_transform(None).unwrap().is_none());
        stage
            .attribute_builder(
                prim.path().append_property("xformOp:translate").unwrap(),
                ValueTypeName::DOUBLE3,
            )
            .set_at(gf::vec3d(1.0, 2.0, 3.0), None)
            .build()
            .expect("authoring the op attribute should succeed");
        assert_eq!(
            query.local_transform(None).unwrap(),
            Some(gf::Mat4d::translation([1.0, 2.0, 3.0]))
        );
    }

    #[test]
    fn cached_static_order_stack_is_not_reused_across_time_modes() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/NoOps")
            .unwrap_or_else(|e| panic!("/World/NoOps resolvable: {e}"));
        stage
            .attribute_builder(
                prim.path().append_property("xformOp:translate").unwrap(),
                ValueTypeName::DOUBLE3,
            )
            .set_at(gf::vec3d(1.0, 2.0, 3.0), None)
            .build()
            .expect("authoring the translate op should succeed");
        // One sampled order and no default: not time-varying by the crate's
        // count, yet the default and timed reads see different orders.
        stage
            .attribute_builder(
                prim.path().append_property("xformOpOrder").unwrap(),
                ValueTypeName::TOKEN_ARRAY,
            )
            .set_at(
                Value::TokenVec(vec![Token::new("xformOp:translate")]),
                TimeCode::new(0.0),
            )
            .build()
            .expect("authoring the sampled order should succeed");
        let mut query = XformQuery::new(&prim);
        assert_eq!(
            query.local_transform(Some(0.0)).unwrap(),
            Some(gf::Mat4d::translation([1.0, 2.0, 3.0]))
        );
        assert_eq!(
            query.local_transform(None).unwrap(),
            Some(gf::Mat4d::IDENTITY),
            "the untimed read has no default order and must not reuse the timed stack"
        );
    }

    #[test]
    fn a_declared_type_change_without_an_order_change_is_seen_by_a_rebuilt_stack() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/FloatRotate")
            .unwrap_or_else(|e| panic!("/World/FloatRotate resolvable: {e}"));
        assert!(local_transform(&prim, None).unwrap().is_some());
        // Redeclare the op's attribute at a type the rotate kind does not
        // hold, with xformOpOrder untouched; a rebuilt stack must recompute
        // whether the op's declaration holds.
        prim.attribute("xformOp:rotateY")
            .clear()
            .expect("clearing the op value")
            .set_type_name(scalar("token"))
            .expect("redeclaring the op attribute's type");
        assert!(local_transform(&prim, None).unwrap().is_none());
    }

    #[test]
    fn order_entry_without_an_attribute_reports_no_transform() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/Dangling")
            .unwrap_or_else(|e| panic!("/World/Dangling resolvable: {e}"));
        assert!(local_transform(&prim, None).unwrap().is_none());
        assert!(
            xform_warning("xformOp:translate", "/World/Dangling", "names no attribute")
                .contains("names no attribute")
        );
    }

    #[test]
    fn warnings_distinguish_a_missing_value_from_an_unknown_op() {
        let stage = xforms_stage();
        let prim = |path: &str| {
            stage
                .prim(path)
                .unwrap_or_else(|e| panic!("{path} resolvable: {e}"))
        };
        // Samples are authored at 1s+ only, so default time has no value: a
        // distinct outcome from an op the evaluator cannot decode.
        assert!(local_transform(&prim("/World/TimeOrient"), None)
            .unwrap()
            .is_none());
        assert!(xform_warning(
            "xformOp:orient",
            "/World/TimeOrient",
            "has no value at the requested time"
        )
        .contains("no value at the requested time"));
        assert!(local_transform(&prim("/World/Unsupported"), None)
            .unwrap()
            .is_none());
        assert!(
            xform_warning("xformOp:flip", "/World/Unsupported", "is not supported")
                .contains("not supported")
        );
    }

    #[test]
    fn local_transform_evaluates_the_orient_at_its_authored_time_only() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/TimeOrient")
            .unwrap_or_else(|e| panic!("/World/TimeOrient resolvable: {e}"));
        assert!(local_transform(&prim, None).unwrap().is_none());
        // quat (cos45, 0, 0, sin45) rotates Z by 90 degrees.
        let matrix = local_transform(&prim, Some(1.0))
            .unwrap()
            .expect("the quaternion evaluates at its sample");
        assert_close(
            &[
                0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ],
            &matrix.0,
        );
    }

    #[test]
    fn local_transform_pairs_rotate_abc_components_by_axis_name() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/TripletZYXAngles")
            .unwrap_or_else(|e| panic!("/World/TripletZYXAngles resolvable: {e}"));
        // rotateZYX (10, 40, 70): the vec's X component rotates about X,
        // Y about Y and Z about Z (axis-NAME pairing, the USD rotateABC
        // contract), multiplied in letter order with the first-named letter
        // leftmost: Rz(70)·Ry(40)·Rx(10), hand-computed row-major. Distinct
        // angles DISCRIMINATE the pairings — with the old coincidental
        // (0, 90, 90) the positional pairing (Z->v0, X->v2) composes the very
        // same matrix, so only (10, 40, 70) truly pins the convention. The
        // TS mirror in xformOps.ts depends on this one.
        let matrix = local_transform(&prim, None)
            .unwrap()
            .expect("the distinct-angle triplet evaluates");
        assert_close(
            &[
                0.262003, 0.963592, -0.05333, 0.0, -0.719846, 0.231937, 0.654237, 0.0, 0.642788,
                -0.133022, 0.754407, 0.0, 0.0, 0.0, 0.0, 1.0,
            ],
            &matrix.0,
        );
    }

    #[test]
    fn local_transform_decodes_float_valued_rotation_degrees() {
        let stage = xforms_stage();
        let prim = stage
            .prim("/World/FloatRotate")
            .unwrap_or_else(|e| panic!("/World/FloatRotate resolvable: {e}"));
        let matrix = local_transform(&prim, None)
            .unwrap()
            .expect("float rotateY evaluates");
        assert_close(&gf::Mat4d::rotation_y(90.0_f64.to_radians()).0, &matrix.0);
    }

    #[test]
    fn cached_queries_replay_the_same_matrices_at_every_time() {
        let stage = xforms_stage();
        // Every op shape the evaluator handles: no ops, translate, triplet
        // rotations, suffixed pivots, `!inverted!`, `!resetXformStack!`, an
        // unsupported op and a sampled quat. The sampled one is the point:
        // its source is resolved once and replayed across times, so a replay
        // that disagreed with a fresh composition would show there first.
        let paths = [
            "/World",
            "/World/TripletZYX",
            "/World/SinglesZYX",
            "/World/Reset",
            "/World/Pivoted",
            "/World/MayaPivot",
            "/World/MayaPivotInvert",
            "/World/Unsupported",
            "/World/TimeOrient",
            "/World/FloatRotate",
            "/World/NoOps",
            "/World/Matrix",
            "/World/SingleAxis",
            "/World/SingularInverse",
            "/World/Dangling",
            "/World/SampledTranslate",
        ];
        for path in paths {
            let prim = stage
                .prim(path)
                .unwrap_or_else(|e| panic!("{path} resolvable: {e}"));
            let mut query = XformQuery::new(&prim);
            for time in [1.0, 2.0, 0.0, 1.0, 2.5, 1.0] {
                let seconds = Some(time);
                assert_eq!(
                    query
                        .local_transform(seconds)
                        .unwrap()
                        .map(|matrix| matrix.0),
                    local_transform(&prim, seconds)
                        .unwrap()
                        .map(|matrix| matrix.0),
                    "{path} at {time}"
                );
            }
            assert_eq!(
                query.local_transform(None).unwrap().map(|matrix| matrix.0),
                local_transform(&prim, None).unwrap().map(|matrix| matrix.0),
                "{path} at the default time"
            );
        }
    }

    fn xforms_stage() -> Stage {
        let path = format!("{}/tests/fixtures/xforms.usda", env!("CARGO_MANIFEST_DIR"));
        Stage::open(&path).expect("xforms.usda opens")
    }

    fn assert_close(expected: &[f64; 16], actual: &[f64; 16]) {
        for (i, (e, a)) in expected.iter().zip(actual).enumerate() {
            assert!((e - a).abs() < 1e-6, "element {i}: expected {e}, got {a}");
        }
    }

    #[test]
    fn blocks_and_missing_values_are_unauthored() {
        assert_eq!(payload(None, &Value::ValueBlock).r#type, "unauthored");
        assert_eq!(payload(None, &Value::None).r#type, "unauthored");
        assert_eq!(payload(None, &Value::ValueBlock).data, json!(null));
    }

    #[test]
    fn payload_to_sdf_round_trips_the_editable_scalars() {
        let cases = [
            ("bool", json!(true), Value::Bool(true)),
            ("uchar", json!(9), Value::Uchar(9)),
            ("int", json!(-3), Value::Int(-3)),
            ("uint", json!(3), Value::Uint(3)),
            ("int64", json!(-4), Value::Int64(-4)),
            ("uint64", json!(4), Value::Uint64(4)),
            ("half", json!(0.5), Value::Half(gf::f16::from_f32(0.5))),
            ("float", json!(1.5), Value::Float(1.5)),
            ("double", json!(2.5), Value::Double(2.5)),
            (
                "timecode",
                json!(10.0),
                Value::TimeCode(sdf::TimeCode(10.0)),
            ),
            ("string", json!("hi"), Value::String("hi".into())),
            ("token", json!("up"), Value::Token("up".into())),
            (
                "assetpath",
                json!("./asset.usda"),
                Value::AssetPath(AssetPath::new("./asset.usda")),
            ),
        ];
        for (r#type, data, expected) in cases {
            let converted = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data,
                truncated: None,
                count: None,
            })
            .unwrap_or_else(|e| panic!("{} should convert: {}", r#type, e));
            assert_eq!(converted, expected, "{}", r#type);
        }
    }

    #[test]
    fn payload_to_sdf_refuses_out_of_range_integers() {
        let cases = [
            ("uchar", json!(256)),
            ("uchar", json!(-1)),
            ("int", json!(2147483648i64)),
            ("int", json!(-2147483649i64)),
            ("uint", json!(4294967296i64)),
            ("uint", json!(-1)),
            ("int64", json!(9223372036854775808u64)),
            ("uint64", json!(-1)),
            ("uint64", json!(1.5)),
            // Fractions never author into an integer family.
            ("int", json!(2.5)),
            ("uchar", json!(1.0)),
        ];
        for (r#type, data) in cases {
            let error = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data,
                truncated: None,
                count: None,
            })
            .expect_err("out-of-range integers must refuse instead of wrapping");
            assert!(error.contains(r#type), "{}: {}", r#type, error);
        }
    }

    #[test]
    fn payload_to_sdf_accepts_extreme_in_range_integers() {
        let cases = [
            ("uchar", json!(255), Value::Uchar(255)),
            ("uchar", json!(0), Value::Uchar(0)),
            ("int", json!(-2147483648), Value::Int(-2147483648)),
            ("int", json!(2147483647), Value::Int(2147483647)),
            ("uint", json!(4294967295u64), Value::Uint(4294967295)),
            (
                "int64",
                json!(-9223372036854775808i64),
                Value::Int64(-9223372036854775808),
            ),
            (
                "int64",
                json!(9223372036854775807i64),
                Value::Int64(9223372036854775807),
            ),
            (
                "uint64",
                json!(18446744073709551615u64),
                Value::Uint64(18446744073709551615),
            ),
        ];
        for (r#type, data, expected) in cases {
            let converted = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data,
                truncated: None,
                count: None,
            })
            .unwrap_or_else(|e| panic!("{} should convert: {}", r#type, e));
            assert_eq!(converted, expected, "{}", r#type);
        }
    }

    #[test]
    fn payload_to_sdf_refuses_non_scalars_and_bad_data() {
        for r#type in ["int_array", "float_array", "vec3f", "dict", "unauthored"] {
            let error = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data: json!(null),
                truncated: None,
                count: None,
            })
            .expect_err("non-scalar families must refuse");
            assert!(error.contains(r#type), "{}", error);
        }
        let error = value_payload_to_sdf(&ValuePayload {
            r#type: "float".to_string(),
            data: json!("abc"),
            truncated: None,
            count: None,
        })
        .expect_err("a non-number where a float belongs must refuse");
        assert!(error.contains("float"), "{}", error);
    }

    #[test]
    fn payload_to_sdf_refuses_float_and_half_overflow() {
        let cases = [
            ("float", json!(1e300)),
            ("float", json!(-1e300)),
            ("half", json!(70000.0)),
            ("half", json!(-70000.0)),
            ("float3", json!([1e300, 0.0, 0.0])),
            ("vec3f", json!([0.0, -1e300, 0.0])),
            ("color3f_array", json!([[1e300, 0.0, 0.0]])),
        ];
        for (r#type, data) in cases {
            let error = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data,
                truncated: None,
                count: None,
            })
            .expect_err("overflowing floats must refuse instead of becoming inf");
            assert!(error.contains("out of range"), "{}: {}", r#type, error);
        }
    }

    #[test]
    fn payload_to_sdf_accepts_in_range_float_and_half_boundaries() {
        let cases = [
            (
                "half",
                json!(65504.0),
                Value::Half(gf::f16::from_f32(65504.0)),
            ),
            (
                "half",
                json!(-65504.0),
                Value::Half(gf::f16::from_f32(-65504.0)),
            ),
            ("float", json!(3.0e38), Value::Float(3.0e38)),
            ("float", json!(-3.0e38), Value::Float(-3.0e38)),
            (
                "float3",
                json!([1.0, 2.0, 3.0]),
                Value::Vec3f(gf::Vec3f {
                    x: 1.0,
                    y: 2.0,
                    z: 3.0,
                }),
            ),
            (
                "color3f_array",
                json!([[0.1, 0.2, 0.3]]),
                Value::Vec3fVec(vec![gf::Vec3f {
                    x: 0.1,
                    y: 0.2,
                    z: 0.3,
                }]),
            ),
        ];
        for (r#type, data, expected) in cases {
            let converted = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data,
                truncated: None,
                count: None,
            })
            .unwrap_or_else(|e| panic!("{} should convert: {}", r#type, e));
            assert_eq!(converted, expected, "{}", r#type);
        }
    }

    #[test]
    fn half3_and_vec3h_payloads_convert_and_check_range() {
        let converted = value_payload_to_sdf(&ValuePayload {
            r#type: "half3".to_string(),
            data: json!([1.5, -2.0, 0.25]),
            truncated: None,
            count: None,
        })
        .expect("half3 should convert");
        match converted {
            Value::Vec3h(v) => {
                assert_eq!(v.x.to_f32(), 1.5);
                assert_eq!(v.y.to_f32(), -2.0);
                assert_eq!(v.z.to_f32(), 0.25);
            }
            other => panic!("expected Vec3h, got {:?}", other),
        }

        let vec3h = value_payload_to_sdf(&ValuePayload {
            r#type: "vec3h".to_string(),
            data: json!([0.5, 0.5, 0.5]),
            truncated: None,
            count: None,
        })
        .expect("vec3h should convert");
        assert!(matches!(vec3h, Value::Vec3h(_)));

        let overflow = value_payload_to_sdf(&ValuePayload {
            r#type: "half3".to_string(),
            data: json!([70000.0, 0.0, 0.0]),
            truncated: None,
            count: None,
        })
        .expect_err("half3 overflow must refuse");
        assert!(overflow.contains("half3"), "{}", overflow);

        let null_data = value_payload_to_sdf(&ValuePayload {
            r#type: "half3".to_string(),
            data: json!(null),
            truncated: None,
            count: None,
        })
        .expect_err("half3 null data must refuse");
        assert!(null_data.contains("half3"), "{}", null_data);
    }

    #[test]
    fn matrix4d_and_quat_payloads_convert_exactly() {
        let matrix = value_payload_to_sdf(&ValuePayload {
            r#type: "matrix4d".to_string(),
            data: json!([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
            truncated: None,
            count: None,
        })
        .expect("matrix4d should convert");
        match matrix {
            Value::Matrix4d(m) => {
                assert_eq!(m.0[0], 0.0);
                assert_eq!(m.0[12], 12.0);
                assert_eq!(m.0[15], 15.0);
            }
            other => panic!("expected Matrix4d, got {:?}", other),
        }

        let quatf = value_payload_to_sdf(&ValuePayload {
            r#type: "quatf".to_string(),
            data: json!([0.5, 0.5, 0.5, 0.5]),
            truncated: None,
            count: None,
        })
        .expect("quatf should convert");
        match quatf {
            Value::Quatf(q) => {
                assert_eq!(q.w, 0.5);
                assert_eq!(q.z, 0.5);
            }
            other => panic!("expected Quatf, got {:?}", other),
        }

        let quatd = value_payload_to_sdf(&ValuePayload {
            r#type: "quatd".to_string(),
            data: json!([1.0, 0.0, 0.0, 0.0]),
            truncated: None,
            count: None,
        })
        .expect("quatd should convert");
        match quatd {
            Value::Quatd(q) => assert_eq!(q.w, 1.0),
            other => panic!("expected Quatd, got {:?}", other),
        }

        let quath = value_payload_to_sdf(&ValuePayload {
            r#type: "quath".to_string(),
            data: json!([0.5, 0.5, 0.0, -0.5]),
            truncated: None,
            count: None,
        })
        .expect("quath should convert");
        match quath {
            Value::Quath(q) => assert_eq!(q.w.to_f32(), 0.5),
            other => panic!("expected Quath, got {:?}", other),
        }
    }

    #[test]
    fn matrix4d_and_quat_payloads_reject_bad_shapes_and_ranges() {
        let bad_shapes = [
            (
                "matrix4d",
                json!([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]),
            ),
            ("quatf", json!([0.5, 0.5])),
            ("quath", json!([70000.0, 0.0, 0.0, 1.0])),
            ("quatd", json!([null, 0.0, 0.0, 1.0])),
        ];
        for (r#type, data) in bad_shapes {
            let error = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data,
                truncated: None,
                count: None,
            })
            .expect_err("bad matrix/quat payloads must refuse");
            assert!(error.contains(r#type), "{}: {}", r#type, error);
        }

        for r#type in ["matrix4d", "quatf", "quatd", "quath"] {
            let error = value_payload_to_sdf(&ValuePayload {
                r#type: r#type.to_string(),
                data: json!(null),
                truncated: None,
                count: None,
            })
            .expect_err("null data must refuse");
            assert!(error.contains(r#type), "{}: {}", r#type, error);
        }
    }

    #[test]
    fn list_op_items_keeps_added_items_and_drops_deleted_items() {
        use openusd::sdf::{ListOp, ListOpType};

        let added = ListOp::<&str>::prepended(["a"])
            .with(ListOpType::Added, ["b"])
            .with(ListOpType::Appended, ["c"]);
        assert_eq!(list_op_items(&added), ["a", "b", "c"]);

        let deleted = added.with(ListOpType::Deleted, ["b"]);
        assert_eq!(list_op_items(&deleted), ["a", "c"]);
    }

    #[test]
    fn list_op_items_returns_only_explicit_items_for_an_explicit_op() {
        use openusd::sdf::{ListOp, ListOpType};

        let explicit = ListOp::<&str>::explicit(["x"]).with(ListOpType::Prepended, ["y"]);
        assert_eq!(list_op_items(&explicit), ["x"]);

        let deleted = explicit.with(ListOpType::Deleted, ["x"]);
        assert_eq!(list_op_items(&deleted), Vec::<&str>::new());
    }
}
