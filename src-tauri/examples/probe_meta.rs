// Diagnostic: dumps the dependency scan plus per-prim metadata (type, active,
// purpose, visibility, instanceable, specifier) for an asset, so a scan or
// traversal surprise can be traced to the authored opinions.
//
//   USD_PATH=<file> [NAME_FILTER=Flattened] cargo run --manifest-path
//   src-tauri/Cargo.toml --example probe_meta
use std::path::PathBuf;

use openusd::usd::Prim;
use usdbee_lib::parser::scan_dependencies;
use usdbee_lib::stage::open_stage;

fn dump(prim: &Prim, depth: usize, filter: Option<&str>) {
    let path = prim.path().to_string();
    let shown = filter.map(|f| path.contains(f)).unwrap_or(true);
    if shown {
        let active = format!("{:?}", prim.is_active());
        let specifier = format!("{:?}", prim.specifier());
        let proto = format!("{:?}", prim.is_prototype());
        let instance_proxy = format!("{:?}", prim.is_instance_proxy());
        let purpose = prim
            .attribute("purpose")
            .get::<openusd::sdf::Value>()
            .map(|v| format!("{v:?}"))
            .unwrap_or_else(|e| format!("err({e})"));
        let visibility = prim
            .attribute("visibility")
            .get::<openusd::sdf::Value>()
            .map(|v| format!("{v:?}"))
            .unwrap_or_else(|e| format!("err({e})"));
        let instanceable = prim
            .attribute("instanceable")
            .get::<openusd::sdf::Value>()
            .map(|v| format!("{v:?}"))
            .unwrap_or_else(|e| format!("err({e})"));
        let refs: Option<openusd::sdf::Value> = prim.get_metadata("references").ok().flatten();
        println!(
            "{:indent$}{path} [{}] active={active} spec={specifier} proto={proto} instproxy={instance_proxy} purpose={purpose} vis={visibility} inst={instanceable} refs={refs:?}",
            "",
            format!("{:?}", prim.type_name()),
            indent = depth * 2,
        );
    }
    for child in prim.children().unwrap_or_default() {
        dump(&child, depth + 1, filter);
    }
}

fn main() {
    let path = PathBuf::from(std::env::var("USD_PATH").expect("USD_PATH"));
    let filter = std::env::var("NAME_FILTER").ok();
    let filter = filter.as_deref();

    match scan_dependencies(&path) {
        Ok(scan) => {
            println!(
                "SCAN root={} degraded={}",
                scan.root.display(),
                scan.degraded
            );
            for entry in &scan.entries {
                println!("DEP key={} {:?}", entry.key, entry.node);
            }
        }
        Err(e) => println!("SCAN ERR {e}"),
    }

    println!("--- prims ---");
    let (stage, _info) = open_stage(&path).expect("open");
    let root = stage.prim(openusd::sdf::Path::abs_root()).expect("root");
    dump(&root, 0, filter);
}
