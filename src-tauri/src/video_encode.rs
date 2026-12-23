use std::collections::HashMap;
use std::io::Cursor;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use mp4::{
    AvcConfig, FourCC, MediaConfig, Mp4Config, Mp4Sample, Mp4Writer, TrackConfig, TrackType,
};
use openh264::encoder::{BitRate, Encoder, EncoderConfig, FrameRate};
use openh264::formats::{RgbSliceU8, YUVBuffer};
use openh264::OpenH264API;
use tauri::ipc::{InvokeBody, Request};
use tauri::State;
use zune_jpeg::zune_core::bytestream::ZCursor;
use zune_jpeg::JpegDecoder;

const MAX_WIDTH: u32 = 3840;
const MAX_HEIGHT: u32 = 2160;
const MAX_FPS: u32 = 1000;
const TICKS_PER_FRAME: u32 = 1000;
const SESSION_HEADER: &str = "x-usdbee-session";
const PATH_HEADER: &str = "x-usdbee-path";
// 0.1 bits per pixel per frame is a typical H.264 capture bitrate.
const PIXELS_PER_BIT: u64 = 10;
// Keep tiny sessions above the rate controller's useful range.
const MIN_BITRATE_BPS: u32 = 100_000;

pub struct VideoEncodeState {
    sessions: Mutex<HashMap<u32, VideoEncoder>>,
    next_id: AtomicU32,
}

impl Default for VideoEncodeState {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            next_id: AtomicU32::new(1),
        }
    }
}

fn header_str<'a>(request: &'a Request, name: &str) -> Result<&'a str, String> {
    request
        .headers()
        .get(name)
        .ok_or_else(|| format!("missing {name} header"))?
        .to_str()
        .map_err(|_| format!("{name} header is not ASCII"))
}

fn session_id(request: &Request) -> Result<u32, String> {
    header_str(request, SESSION_HEADER)?
        .parse()
        .map_err(|_| format!("invalid {SESSION_HEADER} header"))
}

pub(crate) fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[tauri::command]
pub fn video_encode_start(
    width: u32,
    height: u32,
    fps: u32,
    state: State<'_, VideoEncodeState>,
) -> Result<u32, String> {
    let encoder = VideoEncoder::new(&EncodeParams { width, height, fps })?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    state
        .sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, encoder);
    Ok(id)
}

#[tauri::command]
pub fn video_encode_frame(
    request: Request<'_>,
    state: State<'_, VideoEncodeState>,
) -> Result<(), String> {
    let jpeg = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => return Err("video_encode_frame requires a raw body".into()),
    };
    let id = session_id(&request)?;
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let encoder = sessions
        .get_mut(&id)
        .ok_or_else(|| format!("no encode session with id {id}"))?;
    encoder.push_jpeg(jpeg)
}

#[tauri::command]
pub fn video_encode_finish(
    request: Request<'_>,
    state: State<'_, VideoEncodeState>,
) -> Result<u64, String> {
    let id = session_id(&request)?;
    let encoder = state
        .sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id)
        .ok_or_else(|| format!("no encode session with id {id}"))?;
    let path = percent_decode(header_str(&request, PATH_HEADER)?);
    let bytes = encoder.finish()?;
    crate::commands::validate_export(&path, &bytes)?;
    std::fs::write(&path, &bytes).map_err(|e| format!("failed to write {path}: {e}"))?;
    Ok(bytes.len() as u64)
}

#[tauri::command]
pub fn video_encode_abort(
    request: Request<'_>,
    state: State<'_, VideoEncodeState>,
) -> Result<(), String> {
    let id = session_id(&request)?;
    let removed = state
        .sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    match removed {
        Some(_) => Ok(()),
        None => Err(format!("no encode session with id {id}")),
    }
}

pub struct EncodeParams {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

pub struct VideoEncoder {
    params: EncodeParams,
    encoder: Encoder,
    samples: Vec<Vec<u8>>,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
}

impl VideoEncoder {
    pub fn new(params: &EncodeParams) -> Result<Self, String> {
        validate_params(params)?;
        let encoder = Encoder::with_api_config(OpenH264API::from_source(), encoder_config(params))
            .map_err(|e| format!("failed to create h264 encoder: {e}"))?;
        Ok(Self {
            params: EncodeParams {
                width: params.width,
                height: params.height,
                fps: params.fps,
            },
            encoder,
            samples: Vec::new(),
            sps: None,
            pps: None,
        })
    }

    pub fn push_jpeg(&mut self, jpeg: &[u8]) -> Result<(), String> {
        let (width, height, rgb) = self.decode_frame(jpeg)?;
        let rgb_source = RgbSliceU8::new(&rgb, (width as usize, height as usize));
        let yuv = YUVBuffer::from_rgb8_source(rgb_source);
        let bitstream = self
            .encoder
            .encode(&yuv)
            .map_err(|e| format!("h264 encode failed: {e}"))?;
        let annex_b = bitstream.to_vec();
        let nals = split_annex_b(&annex_b);
        if nals.is_empty() {
            return Err("h264 encoder produced no NAL units".into());
        }

        let mut sample = Vec::new();
        for nal in nals {
            let nal_type = nal[0] & 0x1f;
            match nal_type {
                7 => {
                    if self.sps.is_none() {
                        self.sps = Some(nal.to_vec());
                    }
                }
                8 => {
                    if self.pps.is_none() {
                        self.pps = Some(nal.to_vec());
                    }
                }
                _ => {
                    sample.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                    sample.extend_from_slice(nal);
                }
            }
        }
        if self.sps.is_none() || self.pps.is_none() {
            return Err("h264 encoder emitted no SPS/PPS in the first frame".into());
        }
        if sample.is_empty() {
            return Err("h264 encoder produced no video slice".into());
        }
        self.samples.push(sample);
        Ok(())
    }

    fn decode_frame(&self, jpeg: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
        let mut decoder = JpegDecoder::new(ZCursor::new(jpeg));
        decoder
            .decode_headers()
            .map_err(|e| format!("jpeg decode failed: {e}"))?;
        let info = decoder.info().ok_or("jpeg header is missing")?;
        let (width, height) = (info.width as u32, info.height as u32);
        if (width, height) != (self.params.width, self.params.height) {
            return Err(format!(
                "frame size {width}x{height} does not match session size {}x{}",
                self.params.width, self.params.height
            ));
        }
        let len = decoder
            .output_buffer_size()
            .ok_or("jpeg header is missing")?;
        let mut rgb = vec![0u8; len];
        decoder
            .decode_into(&mut rgb)
            .map_err(|e| format!("jpeg decode failed: {e}"))?;
        Ok((width, height, rgb))
    }

    pub fn finish(self) -> Result<Vec<u8>, String> {
        if self.samples.is_empty() {
            return Err("cannot finish video with no frames".into());
        }
        let sps = self.sps.ok_or("missing SPS in h264 stream")?;
        let pps = self.pps.ok_or("missing PPS in h264 stream")?;
        let timescale = self
            .params
            .fps
            .checked_mul(TICKS_PER_FRAME)
            .ok_or("fps is too large for the mp4 timescale")?;

        let config = Mp4Config {
            major_brand: FourCC::from(*b"isom"),
            minor_version: 512,
            compatible_brands: vec![
                FourCC::from(*b"isom"),
                FourCC::from(*b"iso2"),
                FourCC::from(*b"avc1"),
                FourCC::from(*b"mp41"),
            ],
            timescale,
        };
        let mut writer =
            Mp4Writer::write_start(Cursor::new(Vec::new()), &config).map_err(mp4_err)?;
        let track_config = TrackConfig {
            track_type: TrackType::Video,
            timescale,
            language: "und".into(),
            media_conf: MediaConfig::AvcConfig(AvcConfig {
                width: self.params.width as u16,
                height: self.params.height as u16,
                seq_param_set: sps,
                pic_param_set: pps,
            }),
        };
        writer.add_track(&track_config).map_err(mp4_err)?;
        for (index, bytes) in self.samples.into_iter().enumerate() {
            let sample = Mp4Sample {
                start_time: index as u64 * TICKS_PER_FRAME as u64,
                duration: TICKS_PER_FRAME,
                rendering_offset: 0,
                is_sync: index == 0,
                bytes: bytes.into(),
            };
            writer.write_sample(1, &sample).map_err(mp4_err)?;
        }
        writer.write_end().map_err(mp4_err)?;
        Ok(writer.into_writer().into_inner())
    }
}

fn validate_params(params: &EncodeParams) -> Result<(), String> {
    let EncodeParams { width, height, fps } = params;
    if *width == 0 || *height == 0 || width % 16 != 0 || height % 16 != 0 {
        return Err(format!(
            "video dimensions must be non-zero multiples of 16, got {width}x{height}"
        ));
    }
    if *width > MAX_WIDTH || *height > MAX_HEIGHT {
        return Err(format!(
            "video dimensions must be at most {MAX_WIDTH}x{MAX_HEIGHT}, got {width}x{height}"
        ));
    }
    if *fps == 0 || *fps > MAX_FPS {
        return Err(format!("fps must be in 1..={MAX_FPS}, got {fps}"));
    }
    Ok(())
}

fn split_annex_b(data: &[u8]) -> Vec<&[u8]> {
    let mut nals = Vec::new();
    let mut payload_start: Option<usize> = None;
    let mut i = 0;
    while i + 2 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            if let Some(start) = payload_start {
                nals.push(&data[start..i]);
            }
            i += 3;
            payload_start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(start) = payload_start {
        if start < data.len() {
            nals.push(&data[start..]);
        }
    }
    nals.into_iter()
        .map(|nal| {
            let end = nal.iter().rposition(|&b| b != 0).map_or(0, |p| p + 1);
            &nal[..end]
        })
        .filter(|nal| !nal.is_empty())
        .collect()
}

fn encoder_config(params: &EncodeParams) -> EncoderConfig {
    let pixels_per_second = u64::from(params.width)
        .saturating_mul(u64::from(params.height))
        .saturating_mul(u64::from(params.fps));
    let bitrate = (pixels_per_second / PIXELS_PER_BIT)
        .clamp(u64::from(MIN_BITRATE_BPS), u64::from(u32::MAX)) as u32;
    EncoderConfig::new()
        .skip_frames(false)
        .max_frame_rate(FrameRate::from_hz(params.fps as f32))
        .bitrate(BitRate::from_bps(bitrate))
}

fn mp4_err(e: mp4::Error) -> String {
    format!("mp4 write failed: {e}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Manager;

    const FRAME_16X16: &[u8] = include_bytes!("../tests/fixtures/video/frame_16x16.jpg");

    fn params(width: u32, height: u32, fps: u32) -> EncodeParams {
        EncodeParams { width, height, fps }
    }

    #[test]
    fn three_frames_round_trip() {
        let mut encoder = VideoEncoder::new(&params(16, 16, 30)).expect("create encoder");
        for _ in 0..3 {
            encoder.push_jpeg(FRAME_16X16).expect("push frame");
        }
        let bytes = encoder.finish().expect("finish");
        let size = bytes.len() as u64;
        let mut reader = mp4::Mp4Reader::read_header(Cursor::new(bytes), size).expect("parse mp4");

        assert_eq!(reader.tracks().len(), 1);
        let track = reader.tracks().values().next().expect("video track");
        assert_eq!(
            track.track_type().expect("track type"),
            mp4::TrackType::Video
        );
        assert_eq!(track.width(), 16);
        assert_eq!(track.height(), 16);
        let track_id = track.track_id();
        assert_eq!(reader.sample_count(track_id).expect("sample count"), 3);

        let first = reader
            .read_sample(track_id, 1)
            .expect("read sample")
            .expect("sample");
        assert!(first.is_sync);
        assert_eq!(first.duration, 1000);
    }

    #[test]
    fn finish_with_no_frames_refuses() {
        let encoder = VideoEncoder::new(&params(16, 16, 30)).expect("create encoder");
        assert!(encoder.finish().is_err());
    }

    #[test]
    fn mismatched_frame_size_refuses() {
        let mut encoder = VideoEncoder::new(&params(32, 32, 30)).expect("create encoder");
        let err = encoder
            .push_jpeg(FRAME_16X16)
            .expect_err("size mismatch must fail");
        assert!(err.contains("16x16"), "error names frame size: {err}");
        assert!(err.contains("32x32"), "error names session size: {err}");
    }

    #[test]
    fn bad_jpeg_refuses() {
        let mut encoder = VideoEncoder::new(&params(16, 16, 30)).expect("create encoder");
        assert!(encoder.push_jpeg(b"not a jpeg").is_err());
    }

    fn mock_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .manage(VideoEncodeState::default())
            .invoke_handler(tauri::generate_handler![
                video_encode_start,
                video_encode_frame,
                video_encode_finish,
                video_encode_abort
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app should build")
    }

    fn webview(
        app: &tauri::App<tauri::test::MockRuntime>,
    ) -> tauri::WebviewWindow<tauri::test::MockRuntime> {
        tauri::WebviewWindowBuilder::new(app, "main", Default::default())
            .build()
            .expect("mock webview should build")
    }

    fn encode_uri_component(value: &str) -> String {
        value
            .bytes()
            .map(|b| match b {
                b'A'..=b'Z'
                | b'a'..=b'z'
                | b'0'..=b'9'
                | b'-'
                | b'_'
                | b'.'
                | b'!'
                | b'~'
                | b'*'
                | b'\''
                | b'('
                | b')' => (b as char).to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect()
    }

    fn call(
        webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        cmd: &str,
        body: tauri::ipc::InvokeBody,
        session: Option<u32>,
        path: Option<&str>,
    ) -> Result<tauri::ipc::InvokeResponseBody, String> {
        let mut headers = tauri::http::HeaderMap::new();
        if let Some(id) = session {
            headers.insert(
                SESSION_HEADER,
                id.to_string().parse().expect("header value"),
            );
        }
        if let Some(path) = path {
            headers.insert(
                PATH_HEADER,
                encode_uri_component(path).parse().expect("header value"),
            );
        }
        tauri::test::get_ipc_response(
            webview,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(any(windows, target_os = "android")) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .expect("url"),
                body,
                headers,
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map_err(|value| match value {
            serde_json::Value::String(message) => message,
            other => other.to_string(),
        })
    }

    fn start_session(
        webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        width: u32,
        height: u32,
        fps: u32,
    ) -> u32 {
        let body = tauri::ipc::InvokeBody::Json(serde_json::json!({
            "width": width,
            "height": height,
            "fps": fps,
        }));
        call(webview, "video_encode_start", body, None, None)
            .expect("start should succeed")
            .deserialize::<u32>()
            .expect("start returns an id")
    }

    fn sessions_len(app: &tauri::App<tauri::test::MockRuntime>) -> usize {
        app.state::<VideoEncodeState>()
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    #[test]
    fn percent_encoded_path_round_trips() {
        let encoded = "%2Ftmp%2FMy%20Videos%2FCaf%C3%A9%20%E6%BC%A2%E5%AD%97.mp4";
        assert_eq!(percent_decode(encoded), "/tmp/My Videos/Café 漢字.mp4");
    }

    #[test]
    fn unknown_session_is_readable_error() {
        let app = mock_app();
        let webview = webview(&app);
        let baseline = sessions_len(&app);
        let id = start_session(&webview, 16, 16, 30);
        assert_eq!(sessions_len(&app), baseline + 1);

        call(
            &webview,
            "video_encode_abort",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            None,
        )
        .expect("abort should succeed");
        assert_eq!(sessions_len(&app), baseline, "abort must drop the session");

        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("out.mp4");
        let err = call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(path.to_string_lossy().as_ref()),
        )
        .expect_err("finish on aborted session must fail");
        assert!(err.contains("no encode session"), "readable error: {err}");
        assert_eq!(sessions_len(&app), baseline, "no session may leak");

        let missing_header = call(
            &webview,
            "video_encode_abort",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            None,
            None,
        )
        .expect_err("missing session header must fail");
        assert!(
            missing_header.contains(SESSION_HEADER),
            "names the header: {missing_header}"
        );
    }

    #[test]
    fn finish_writes_validated_mp4() {
        let app = mock_app();
        let webview = webview(&app);
        let dir = tempfile::tempdir().expect("temp dir");
        let baseline = sessions_len(&app);

        let id = start_session(&webview, 16, 16, 30);
        let err = call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            None,
        )
        .expect_err("non-raw frame body must fail");
        assert!(err.contains("raw"), "readable error: {err}");

        call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Raw(FRAME_16X16.to_vec()),
            Some(id),
            None,
        )
        .expect("push fixture frame");

        let exe_path = dir.path().join("out.exe");
        let err = call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(exe_path.to_string_lossy().as_ref()),
        )
        .expect_err("finish to .exe must fail");
        assert!(
            err.contains("Unsupported export format"),
            "whitelist error: {err}"
        );
        assert!(!exe_path.exists(), "invalid path must not be written");
        assert_eq!(sessions_len(&app), baseline, "finish must drop the session");

        let id = start_session(&webview, 16, 16, 30);
        call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Raw(FRAME_16X16.to_vec()),
            Some(id),
            None,
        )
        .expect("push fixture frame");
        let mp4_path = dir.path().join("My Café 漢字.mp4");
        let written = call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(mp4_path.to_string_lossy().as_ref()),
        )
        .expect("finish to .mp4 should succeed")
        .deserialize::<u64>()
        .expect("finish returns bytes written");
        let bytes = std::fs::read(&mp4_path).expect("mp4 file exists");
        assert_eq!(written, bytes.len() as u64);

        let reader = mp4::Mp4Reader::read_header(Cursor::new(bytes.clone()), bytes.len() as u64)
            .expect("parsable mp4");
        assert_eq!(reader.tracks().len(), 1);
        let track = reader.tracks().values().next().expect("video track");
        assert_eq!(track.width(), 16);
        assert_eq!(track.height(), 16);
        let track_id = track.track_id();
        assert_eq!(reader.sample_count(track_id).expect("sample count"), 1);
    }

    #[test]
    fn capture_resolution_emits_every_frame() {
        let session = params(1920, 1072, 30);
        let mut encoder =
            Encoder::with_api_config(OpenH264API::from_source(), encoder_config(&session))
                .expect("create encoder");
        let (width, height) = (session.width as usize, session.height as usize);
        for index in 0..5u32 {
            let yuv: Vec<u8> = (0..3 * width * height / 2)
                .map(|n| ((n + index as usize * width) % 256) as u8)
                .collect();
            let frame = YUVBuffer::from_vec(yuv, width, height);
            let bitstream = encoder.encode(&frame).expect("encode frame");
            assert!(
                !split_annex_b(&bitstream.to_vec()).is_empty(),
                "frame {index} produced no NAL units"
            );
        }
    }
}
