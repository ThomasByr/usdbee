use std::path::{Path, PathBuf};
use std::time::Instant;

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn main() {
    let mut args = std::env::args().skip(1);
    let maps_dir = args.next().map(PathBuf::from).unwrap_or_else(|| {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/full_assets/StandardShaderBall/maps")
    });
    let max_size: u32 = args
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(2048);

    let mut files: Vec<PathBuf> = std::fs::read_dir(&maps_dir)
        .unwrap_or_else(|error| {
            eprintln!("failed to read {}: {error}", maps_dir.display());
            std::process::exit(1);
        })
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("exr"))
        })
        .collect();
    files.sort();

    let wall_start = Instant::now();
    let mut total_bytes = 0_usize;
    let mut failures = 0_usize;
    for path in &files {
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let started = Instant::now();
        match usdbee_lib::exr_decode::decode_exr_frame(path, max_size) {
            Ok(frame) => {
                let millis = started.elapsed().as_secs_f64() * 1000.0;
                let width = u32_at(&frame, 0);
                let height = u32_at(&frame, 4);
                let mib = frame.len() as f64 / (1024.0 * 1024.0);
                total_bytes += frame.len();
                println!("{name}: {millis:.1} ms {width}x{height} {mib:.2} MiB");
            }
            Err(error) => {
                failures += 1;
                println!("{name}: ERROR {error}");
            }
        }
    }

    let total_mib = total_bytes as f64 / (1024.0 * 1024.0);
    println!(
        "TOTAL: {} files, {:.1} ms, {:.2} MiB (max_size {max_size})",
        files.len(),
        wall_start.elapsed().as_secs_f64() * 1000.0,
        total_mib
    );
    if failures > 0 {
        std::process::exit(1);
    }
}
