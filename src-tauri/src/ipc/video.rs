use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::ipc::{InvokeBody, Request};
use tauri::State;

use crate::export_util::{percent_decode, validate_video_export};
use crate::video_encode::{
    audio_channel_config, audio_freq_index, AudioFrame, AudioTrack, AudioTrackConfig, EncodeParams,
    VideoEncoder, DEFAULT_QUALITY,
};

const SESSION_HEADER: &str = "x-usdbee-session";
const PATH_HEADER: &str = "x-usdbee-path";
const LOOP_HEADER: &str = "x-usdbee-loop";
const AUDIO_HEADER: &str = "x-usdbee-audio";
const SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

struct EncodeSession {
    encoder: VideoEncoder,
    last_used: Instant,
    audio: Option<AudioTrack>,
}

pub struct VideoEncodeState {
    sessions: Mutex<HashMap<u32, EncodeSession>>,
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

fn parse_loop_playback(value: Option<&str>) -> Result<bool, String> {
    match value {
        None | Some("0") | Some("false") => Ok(false),
        Some("1") | Some("true") => Ok(true),
        Some(other) => Err(format!("invalid {LOOP_HEADER} header: {other}")),
    }
}

fn loop_playback(request: &Request) -> Result<bool, String> {
    let value = match request.headers().get(LOOP_HEADER) {
        Some(raw) => Some(
            raw.to_str()
                .map_err(|_| format!("{LOOP_HEADER} header is not ASCII"))?,
        ),
        None => None,
    };
    parse_loop_playback(value)
}

fn parse_audio_config(value: &str) -> Result<AudioTrackConfig, String> {
    let parts: Vec<&str> = value.split('/').collect();
    if parts.len() != 3 {
        return Err(format!(
            "invalid {AUDIO_HEADER} header {value}: expected sample_rate/channels/bitrate"
        ));
    }
    let sample_rate = parts[0]
        .parse::<u32>()
        .map_err(|_| format!("invalid {AUDIO_HEADER} sample rate: {}", parts[0]))?;
    let channels = parts[1]
        .parse::<u32>()
        .map_err(|_| format!("invalid {AUDIO_HEADER} channel count: {}", parts[1]))?;
    let bitrate = parts[2]
        .parse::<u32>()
        .map_err(|_| format!("invalid {AUDIO_HEADER} bitrate: {}", parts[2]))?;
    let config = audio_track_config(sample_rate, channels, bitrate)
        .map_err(|msg| format!("invalid {AUDIO_HEADER} header: {msg}"))?;
    Ok(config)
}

fn audio_track_config(
    sample_rate: u32,
    channels: u32,
    bitrate: u32,
) -> Result<AudioTrackConfig, String> {
    audio_freq_index(sample_rate)?;
    audio_channel_config(channels)?;
    if bitrate == 0 {
        return Err("bitrate must be non-zero".into());
    }
    Ok(AudioTrackConfig {
        sample_rate,
        channels,
        bitrate,
    })
}

fn audio_config_header(request: &Request) -> Result<Option<AudioTrackConfig>, String> {
    match request.headers().get(AUDIO_HEADER) {
        None => Ok(None),
        Some(raw) => {
            let value = raw
                .to_str()
                .map_err(|_| format!("{AUDIO_HEADER} header is not ASCII"))?;
            parse_audio_config(value).map(Some)
        }
    }
}

fn read_audio_u32(bytes: &[u8], offset: &mut usize, what: &str) -> Result<u32, String> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| format!("audio body offset overflows reading {what}"))?;
    let slice = bytes
        .get(*offset..end)
        .ok_or_else(|| format!("audio body is truncated reading {what}"))?;
    *offset = end;
    Ok(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn parse_audio_frames(body: &[u8]) -> Result<Vec<AudioFrame>, String> {
    let mut offset = 0usize;
    let frame_count = read_audio_u32(body, &mut offset, "the frame count")?;
    if frame_count == 0 {
        return Err("audio body contains no frames".into());
    }
    let mut frames = Vec::new();
    for index in 0..frame_count {
        let bytes_len = read_audio_u32(body, &mut offset, "a frame header")?;
        let samples = read_audio_u32(body, &mut offset, "a frame header")?;
        if bytes_len == 0 {
            return Err(format!("audio frame {index} has zero bytes"));
        }
        if samples == 0 {
            return Err(format!("audio frame {index} has zero samples"));
        }
        let end = offset
            .checked_add(bytes_len as usize)
            .ok_or_else(|| format!("audio frame {index} length overflows"))?;
        let bytes = body
            .get(offset..end)
            .ok_or_else(|| {
                format!(
                    "audio frame {index} is truncated: needs {bytes_len} bytes, {} remain",
                    body.len() - offset
                )
            })?
            .to_vec();
        frames.push(AudioFrame { bytes, samples });
        offset = end;
    }
    if offset != body.len() {
        return Err(format!(
            "audio body has {} trailing bytes after {frame_count} frames",
            body.len() - offset
        ));
    }
    Ok(frames)
}

#[tauri::command]
pub fn video_encode_start(
    width: u32,
    height: u32,
    fps: u32,
    quality: Option<f32>,
    state: State<'_, VideoEncodeState>,
) -> Result<u32, String> {
    let encoder = VideoEncoder::new(&EncodeParams {
        width,
        height,
        fps,
        quality: quality.unwrap_or(DEFAULT_QUALITY),
    })?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let now = Instant::now();
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    prune_idle_sessions(&mut sessions, now);
    sessions.insert(
        id,
        EncodeSession {
            encoder,
            last_used: now,
            audio: None,
        },
    );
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
    let session = sessions
        .get_mut(&id)
        .ok_or_else(|| format!("no encode session with id {id}"))?;
    session.encoder.push_jpeg(jpeg)?;
    session.last_used = Instant::now();
    Ok(())
}

#[tauri::command]
pub fn video_encode_audio(
    request: Request<'_>,
    state: State<'_, VideoEncodeState>,
) -> Result<(), String> {
    let id = session_id(&request)?;
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let session = sessions
        .get_mut(&id)
        .ok_or_else(|| format!("no encode session with id {id}"))?;
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => return Err("video_encode_audio requires a raw body".into()),
    };
    let config = audio_config_header(&request)?;
    let frames = parse_audio_frames(bytes)?;
    match &mut session.audio {
        Some(audio) => {
            if let Some(config) = config {
                if config != audio.config {
                    return Err(format!(
                        "audio config conflict: session has {}/{}/{}, got {}/{}/{}",
                        audio.config.sample_rate,
                        audio.config.channels,
                        audio.config.bitrate,
                        config.sample_rate,
                        config.channels,
                        config.bitrate
                    ));
                }
            }
            audio.frames.extend(frames);
        }
        None => {
            let config = config
                .ok_or_else(|| format!("missing {AUDIO_HEADER} header on the first audio call"))?;
            session.audio = Some(AudioTrack { config, frames });
        }
    }
    session.last_used = Instant::now();
    Ok(())
}

#[tauri::command]
pub fn video_encode_finish(
    request: Request<'_>,
    state: State<'_, VideoEncodeState>,
) -> Result<u64, String> {
    let id = session_id(&request)?;
    let loop_enabled = loop_playback(&request)?;
    let session = state
        .sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id)
        .ok_or_else(|| format!("no encode session with id {id}"))?;
    let path = percent_decode(header_str(&request, PATH_HEADER)?);
    let EncodeSession { encoder, audio, .. } = session;
    let bytes = encoder.finish_with_audio(loop_enabled, audio)?;
    validate_video_export(&path, &bytes)?;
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

fn prune_idle_sessions(sessions: &mut HashMap<u32, EncodeSession>, now: Instant) {
    sessions.retain(|_, session| {
        now.saturating_duration_since(session.last_used) <= SESSION_IDLE_TIMEOUT
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use tauri::Manager;

    const FRAME_16X16: &[u8] = include_bytes!("../../tests/fixtures/video/frame_16x16.jpg");

    fn params(width: u32, height: u32, fps: u32) -> EncodeParams {
        EncodeParams {
            width,
            height,
            fps,
            quality: DEFAULT_QUALITY,
        }
    }

    fn mock_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .manage(VideoEncodeState::default())
            .invoke_handler(tauri::generate_handler![
                video_encode_start,
                video_encode_frame,
                video_encode_audio,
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
        loop_header: Option<&str>,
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
        if let Some(value) = loop_header {
            headers.insert(LOOP_HEADER, value.parse().expect("loop header value"));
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
        quality: Option<f32>,
    ) -> u32 {
        let mut body = serde_json::json!({
            "width": width,
            "height": height,
            "fps": fps,
        });
        if let Some(quality) = quality {
            body["quality"] = serde_json::json!(quality);
        }
        call(
            webview,
            "video_encode_start",
            tauri::ipc::InvokeBody::Json(body),
            None,
            None,
            None,
        )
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
    fn finish_writes_validated_mp4() {
        let app = mock_app();
        let webview = webview(&app);
        let dir = tempfile::tempdir().expect("temp dir");
        let baseline = sessions_len(&app);

        let id = start_session(&webview, 16, 16, 30, None);
        let err = call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            None,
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
            Some("0"),
        )
        .expect_err("finish to .exe must fail");
        assert!(
            err.contains("Unsupported export format"),
            "whitelist error: {err}"
        );
        assert!(!exe_path.exists(), "invalid path must not be written");
        assert_eq!(sessions_len(&app), baseline, "finish must drop the session");

        let id = start_session(&webview, 16, 16, 30, None);
        call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Raw(FRAME_16X16.to_vec()),
            Some(id),
            None,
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
            Some("0"),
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
    fn loop_header_parses_known_values() {
        assert_eq!(parse_loop_playback(None), Ok(false));
        assert_eq!(parse_loop_playback(Some("0")), Ok(false));
        assert_eq!(parse_loop_playback(Some("false")), Ok(false));
        assert_eq!(parse_loop_playback(Some("1")), Ok(true));
        assert_eq!(parse_loop_playback(Some("true")), Ok(true));
        let err = parse_loop_playback(Some("yes")).expect_err("unknown value must fail");
        assert!(err.contains(LOOP_HEADER), "names header: {err}");
        for bad in ["loop", "2"] {
            let err = parse_loop_playback(Some(bad)).expect_err("invalid loop header must fail");
            assert!(err.contains(LOOP_HEADER), "names header: {err}");
        }
    }

    #[test]
    fn parse_audio_config_rejects_invalid_config() {
        for bad in [
            "",
            "48000",
            "48000/2",
            "48000/2/192000/extra",
            "44100/2/192000",
            "48000/3/192000",
            "48000/2/0",
            "48000/2/abc",
        ] {
            assert!(
                parse_audio_config(bad).is_err(),
                "invalid config must be rejected: {bad}"
            );
        }
        let config = parse_audio_config("48000/2/192000").expect("valid config parses");
        assert_eq!(config.sample_rate, 48000);
        assert_eq!(config.channels, 2);
        assert_eq!(config.bitrate, 192_000);
    }

    fn audio_body(frames: &[(u32, &[u8])]) -> Vec<u8> {
        let mut body = Vec::new();
        body.extend_from_slice(&(frames.len() as u32).to_be_bytes());
        for (samples, bytes) in frames {
            body.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
            body.extend_from_slice(&samples.to_be_bytes());
            body.extend_from_slice(bytes);
        }
        body
    }

    fn call_audio(
        webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        body: tauri::ipc::InvokeBody,
        session: Option<u32>,
        audio_header: Option<&str>,
    ) -> Result<tauri::ipc::InvokeResponseBody, String> {
        let mut headers = tauri::http::HeaderMap::new();
        if let Some(id) = session {
            headers.insert(
                SESSION_HEADER,
                id.to_string().parse().expect("header value"),
            );
        }
        if let Some(value) = audio_header {
            headers.insert(AUDIO_HEADER, value.parse().expect("audio header value"));
        }
        tauri::test::get_ipc_response(
            webview,
            tauri::webview::InvokeRequest {
                cmd: "video_encode_audio".into(),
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

    fn finish_to_bytes(
        webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        id: u32,
        name: &str,
    ) -> Vec<u8> {
        call(
            webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Raw(FRAME_16X16.to_vec()),
            Some(id),
            None,
            None,
        )
        .expect("push fixture frame");
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join(name);
        call(
            webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(path.to_string_lossy().as_ref()),
            Some("0"),
        )
        .expect("finish should succeed");
        std::fs::read(&path).expect("read mp4")
    }

    fn audio_track_info(bytes: Vec<u8>) -> (u32, u32, usize) {
        let size = bytes.len() as u64;
        let reader = mp4::Mp4Reader::read_header(Cursor::new(bytes), size).expect("parse mp4");
        let audio = reader
            .tracks()
            .values()
            .find(|track| track.track_type().expect("track type") == mp4::TrackType::Audio)
            .expect("audio track");
        (audio.track_id(), audio.timescale(), reader.tracks().len())
    }

    #[test]
    fn audio_session_muxes_aac_track() {
        let app = mock_app();
        let webview = webview(&app);
        let id = start_session(&webview, 16, 16, 30, None);
        let body = audio_body(&[
            (1024, b"frame-0".as_slice()),
            (1024, b"frame-1".as_slice()),
            (512, b"frame-2".as_slice()),
        ]);
        call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(body),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect("push audio frames");
        let bytes = finish_to_bytes(&webview, id, "audio.mp4");

        let size = bytes.len() as u64;
        let mut reader = mp4::Mp4Reader::read_header(Cursor::new(bytes), size).expect("parse mp4");
        assert_eq!(reader.tracks().len(), 2);
        let audio = reader
            .tracks()
            .values()
            .find(|track| track.track_type().expect("track type") == mp4::TrackType::Audio)
            .expect("audio track");
        let audio_id = audio.track_id();
        assert_eq!(audio.timescale(), 48000);
        assert_eq!(reader.sample_count(audio_id).expect("sample count"), 3);

        let expected = [
            (1024u32, b"frame-0".as_slice(), 0u64),
            (1024, b"frame-1".as_slice(), 1024),
            (512, b"frame-2".as_slice(), 2048),
        ];
        for (index, (samples, expected_bytes, start_time)) in expected.into_iter().enumerate() {
            let sample = reader
                .read_sample(audio_id, index as u32 + 1)
                .expect("read audio sample")
                .expect("audio sample exists");
            assert!(sample.is_sync);
            assert_eq!(sample.start_time, start_time);
            assert_eq!(sample.duration, samples);
            assert_eq!(sample.bytes.as_ref(), expected_bytes);
            assert_eq!(sample.rendering_offset, 0);
        }
        let last = reader
            .read_sample(audio_id, 3)
            .expect("read last sample")
            .expect("last sample");
        assert_eq!(last.start_time + u64::from(last.duration), 2560);
    }

    #[test]
    fn audio_command_rejects_conflicting_config() {
        let app = mock_app();
        let webview = webview(&app);
        let id = start_session(&webview, 16, 16, 30, None);
        call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(audio_body(&[(1024, b"frame-0".as_slice())])),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect("first audio call");
        call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(audio_body(&[(1024, b"frame-1".as_slice())])),
            Some(id),
            None,
        )
        .expect("later call without config header");
        call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(audio_body(&[(512, b"frame-2".as_slice())])),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect("same config header");
        let err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(audio_body(&[(512, b"frame-3".as_slice())])),
            Some(id),
            Some("48000/2/128000"),
        )
        .expect_err("conflicting config must fail");
        assert!(
            err.contains("audio config conflict"),
            "names conflict: {err}"
        );
        assert!(
            err.contains("48000/2/192000"),
            "includes existing config: {err}"
        );
        assert!(
            err.contains("48000/2/128000"),
            "includes incoming config: {err}"
        );

        let bytes = finish_to_bytes(&webview, id, "conflict.mp4");
        let (audio_id, _, track_count) = audio_track_info(bytes.clone());
        assert_eq!(track_count, 2);
        let size = bytes.len() as u64;
        let reader = mp4::Mp4Reader::read_header(Cursor::new(bytes), size).expect("parse mp4");
        assert_eq!(reader.sample_count(audio_id).expect("sample count"), 3);
    }

    #[test]
    fn prune_idle_sessions_drops_stale_entries() {
        let now = Instant::now();
        let mut sessions = HashMap::new();
        sessions.insert(
            1,
            EncodeSession {
                encoder: VideoEncoder::new(&params(16, 16, 30)).expect("create encoder"),
                last_used: now - SESSION_IDLE_TIMEOUT - Duration::from_secs(1),
                audio: None,
            },
        );
        sessions.insert(
            2,
            EncodeSession {
                encoder: VideoEncoder::new(&params(16, 16, 30)).expect("create encoder"),
                last_used: now - Duration::from_secs(60),
                audio: None,
            },
        );
        prune_idle_sessions(&mut sessions, now);
        assert!(!sessions.contains_key(&1), "stale session must be removed");
        assert!(sessions.contains_key(&2), "fresh session must remain");
    }

    #[test]
    fn finish_rejects_image_extension_for_video_export() {
        let app = mock_app();
        let webview = webview(&app);
        let dir = tempfile::tempdir().expect("temp dir");
        let baseline = sessions_len(&app);

        let id = start_session(&webview, 16, 16, 30, None);
        call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Raw(FRAME_16X16.to_vec()),
            Some(id),
            None,
            None,
        )
        .expect("push fixture frame");

        let png_path = dir.path().join("out.png");
        let err = call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(png_path.to_string_lossy().as_ref()),
            Some("0"),
        )
        .expect_err("finish to .png must fail for a video encode");
        assert_eq!(
            err, "Unsupported export format 'png'. Allowed formats: mp4.",
            "video export only allows mp4"
        );
        assert!(
            !png_path.exists(),
            "rejected video export must not be written"
        );
        assert_eq!(sessions_len(&app), baseline, "finish must drop the session");

        let id = start_session(&webview, 16, 16, 30, None);
        call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Raw(FRAME_16X16.to_vec()),
            Some(id),
            None,
            None,
        )
        .expect("push fixture frame");
        let mp4_path = dir.path().join("out.mp4");
        let written = call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(mp4_path.to_string_lossy().as_ref()),
            Some("0"),
        )
        .expect("finish to .mp4 should succeed")
        .deserialize::<u64>()
        .expect("finish returns bytes written");
        assert!(mp4_path.exists(), "accepted video export is written");
        assert_eq!(
            written,
            std::fs::read(&mp4_path).expect("mp4 readable").len() as u64
        );
    }
}
