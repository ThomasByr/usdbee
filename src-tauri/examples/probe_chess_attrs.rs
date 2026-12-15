// Temporary diagnostic: dump mesh orientation / subdivision attributes for the chess set.
use std::path::PathBuf;

use openusd::usd::Prim;
use openusd::vt::Value;
use usdbee_lib::stage::open_stage;

fn dump(prim: &Prim, filter: &str) {
    let path = prim.path().to_string();
    if path.contains(filter) {
        let attrs = [
            "orientation",
            "doubleSided",
            "subdivisionScheme",
            "normals",
            "faceVaryingLinearInterpolation",
            "primvars:normals",
        ];
        let mut shown = Vec::new();
        for a in attrs {
            if let Ok(v) = prim.attribute(a).get::<Value>() {
                let txt = format!("{v:?}");
                shown.push(format!("{a}={}", &txt[..txt.len().min(140)]));
            }
        }
        println!("{path}: {}", shown.join(" | "));
    }
    for child in prim.children().unwrap_or_default() {
        dump(&child, filter);
    }
}

fn main() {
    let path = std::env::var("USD_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("assets/full_assets/OpenChessSet/chess_set.usda"));
    let filter = std::env::var("NAME_FILTER").unwrap_or_else(|_| "/Geom/Render".to_string());
    let (stage, _info) = open_stage(&path).expect("open stage");
    let root = stage.prim(openusd::sdf::Path::abs_root()).expect("root");
    dump(&root, &filter);
}
