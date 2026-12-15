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
            match prim.attribute(a).get::<Value>() {
                Ok(v) => {
                    let txt = format!("{v:?}");
                    let short: String = txt.chars().take(140).collect();
                    shown.push(format!("{a}={short}"));
                }
                Err(e) => shown.push(format!("{a}=<error: {e:?}>")),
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
