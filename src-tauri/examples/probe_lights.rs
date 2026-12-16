// Temporary diagnostic: dump stage light data (kind, intensity, size, world pose).
use std::path::PathBuf;

use usdbee_lib::lights::stage_lights;
use usdbee_lib::stage::open_stage;

fn main() {
    let path = std::env::var("USD_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from("assets/full_assets/StandardShaderBall/standard_shader_ball_scene.usda")
        });
    let (stage, _info) = open_stage(&path).expect("open stage");
    for l in stage_lights(&stage, None) {
        println!(
            "{} kind={} intensity={} exposure={} w={:?} h={:?} r={:?} enabled={} xf={:?}",
            l.path,
            l.kind,
            l.intensity,
            l.exposure,
            l.width,
            l.height,
            l.radius,
            l.enabled,
            l.world_transform
        );
    }
}
