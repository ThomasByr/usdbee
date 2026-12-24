use std::time::Instant;

use usdbee_lib::video_encode::{EncodeParams, VideoEncoder};

fn main() {
    let mut args = std::env::args().skip(1);
    let path = args.next().expect("jpeg path");
    let frames: usize = args
        .next()
        .map(|v| v.parse().expect("frame count"))
        .unwrap_or(30);
    let out_path = args.next();
    let jpeg = std::fs::read(&path).expect("read jpeg");
    let started = Instant::now();
    let mut encoder = VideoEncoder::new(&EncodeParams {
        width: 1920,
        height: 1072,
        fps: 30,
        quality: 0.5,
    })
    .expect("create encoder");
    for index in 0..frames {
        encoder
            .push_jpeg(&jpeg)
            .unwrap_or_else(|error| panic!("frame {index}: {error}"));
    }
    let bytes = encoder.finish(false).expect("finish");
    if let Some(out_path) = out_path {
        std::fs::write(out_path, &bytes).expect("write mp4");
    }
    println!(
        "frames={frames} total_ms={:.1} bytes={}",
        started.elapsed().as_secs_f64() * 1000.0,
        bytes.len()
    );
}
