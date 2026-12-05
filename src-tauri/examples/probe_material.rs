// Materials diagnostic: serializes `material_info` for every prim (or the ones
// whose path contains NAME_FILTER) so two crate versions can be compared line
// by line.
//
//   USD_PATH=<file> [NAME_FILTER=text] cargo run --manifest-path
//   src-tauri/Cargo.toml --example probe_material
use std::path::PathBuf;

use openusd::sdf;
use openusd::usd::PrimPredicate;
use usdbee_lib::materials::material_info;
use usdbee_lib::stage::open_stage;

fn main() {
    let path = std::env::var("USD_PATH").expect("USD_PATH");
    let filter = std::env::var("NAME_FILTER").unwrap_or_default();
    let (stage, _info) = open_stage(&PathBuf::from(&path)).expect("stage opens");

    let mut paths: Vec<String> = Vec::new();
    stage
        .traverse(PrimPredicate::default(), |prim_path| {
            let spelled = prim_path.to_string();
            if filter.is_empty() || spelled.contains(&filter) {
                paths.push(spelled);
            }
        })
        .expect("traverse");

    println!("STAGE {path}");
    for prim_path in paths {
        let Ok(prim) = stage.prim(sdf::try_into_path(&prim_path).unwrap_or_default()) else {
            println!("MATERIAL {prim_path} err=no-prim");
            continue;
        };
        if matches!(prim.type_name(), Ok(Some(name)) if name.as_str() == "Material") {
            continue;
        }
        match material_info(&stage, &prim_path) {
            Ok(info) => {
                let json = serde_json::to_string(&info).unwrap_or_default();
                println!("MATERIAL {prim_path} {json}");
            }
            Err(error) => println!("MATERIAL {prim_path} err={error}"),
        }
    }
}
