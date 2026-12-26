use std::collections::HashMap;
use std::io::Cursor;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use mp4::{
    AacConfig, AudioObjectType, AvcConfig, ChannelConfig, FourCC, MediaConfig, Mp4Config,
    Mp4Sample, Mp4Writer, SampleFreqIndex, TrackConfig, TrackType,
};
use openh264::encoder::{BitRate, Encoder, EncoderConfig, FrameRate, RateControlMode};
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
const LOOP_HEADER: &str = "x-usdbee-loop";
const AUDIO_HEADER: &str = "x-usdbee-audio";
const DEFAULT_QUALITY: f32 = 0.5;
const MIN_QUALITY: f32 = 0.1;
const MAX_QUALITY: f32 = 1.0;
// Quality 0.1..=1.0 maps to 0.02..=0.20 bits per pixel per frame.
const MIN_BPPPF: f64 = 0.02;
const BPPPF_SLOPE: f64 = 0.2;
// Keep tiny sessions above the rate controller's useful range.
const MIN_BITRATE_BPS: u32 = 100_000;
const SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
// OpenH264 logs startup warnings during InitializeExt, before the crate applies
// its quiet default. Set the same quiet trace level first; these are expected
// configuration warnings, not encode failures.
const ENCODER_OPTION_TRACE_LEVEL: std::os::raw::c_int = 25;
const WELS_LOG_QUIET: std::os::raw::c_int = 0;

struct EncodeSession {
    encoder: VideoEncoder,
    last_used: Instant,
    audio: Option<AudioTrack>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct AudioTrackConfig {
    sample_rate: u32,
    channels: u32,
    bitrate: u32,
}

struct AudioFrame {
    bytes: Vec<u8>,
    samples: u32,
}

struct AudioTrack {
    config: AudioTrackConfig,
    frames: Vec<AudioFrame>,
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

fn audio_freq_index(sample_rate: u32) -> Result<SampleFreqIndex, String> {
    match sample_rate {
        48000 => Ok(SampleFreqIndex::Freq48000),
        other => Err(format!(
            "unsupported audio sample rate {other}: only 48000 Hz is supported"
        )),
    }
}

fn audio_channel_config(channels: u32) -> Result<ChannelConfig, String> {
    match channels {
        1 => Ok(ChannelConfig::Mono),
        2 => Ok(ChannelConfig::Stereo),
        other => Err(format!(
            "unsupported audio channel count {other}: only mono and stereo are supported"
        )),
    }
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
    pub quality: f32,
}

struct EncodedSample {
    bytes: Vec<u8>,
    is_sync: bool,
}

pub struct VideoEncoder {
    params: EncodeParams,
    encoder: Encoder,
    samples: Vec<EncodedSample>,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
    rgb: Vec<u8>,
    yuv: YUVBuffer,
    annex_b: Vec<u8>,
}

impl VideoEncoder {
    pub fn new(params: &EncodeParams) -> Result<Self, String> {
        validate_params(params)?;
        let mut encoder =
            Encoder::with_api_config(OpenH264API::from_source(), encoder_config(params))
                .map_err(|e| format!("failed to create h264 encoder: {e}"))?;
        // SAFETY: OpenH264 allows TRACE_LEVEL before InitializeExt; the crate
        // applies the same quiet default after initialization.
        unsafe {
            let mut level = WELS_LOG_QUIET;
            let _ = encoder.raw_api().set_option(
                ENCODER_OPTION_TRACE_LEVEL,
                (&mut level as *mut std::os::raw::c_int).cast::<std::os::raw::c_void>(),
            );
        }
        Ok(Self {
            params: EncodeParams {
                width: params.width,
                height: params.height,
                fps: params.fps,
                quality: params.quality,
            },
            encoder,
            samples: Vec::new(),
            sps: None,
            pps: None,
            rgb: Vec::new(),
            yuv: YUVBuffer::new(params.width as usize, params.height as usize),
            annex_b: Vec::new(),
        })
    }

    pub fn push_jpeg(&mut self, jpeg: &[u8]) -> Result<(), String> {
        let (width, height, rgb_len) = self.decode_frame_into(jpeg)?;
        let expected_rgb_len = (width as usize)
            .checked_mul(height as usize)
            .and_then(|pixels| pixels.checked_mul(3))
            .ok_or_else(|| format!("frame size {width}x{height} overflows a byte count"))?;
        if rgb_len != expected_rgb_len {
            return Err(format!(
                "decoded frame has {rgb_len} bytes, expected {expected_rgb_len} for {width}x{height} RGB"
            ));
        }
        let rgb_source = RgbSliceU8::new(&self.rgb[..rgb_len], (width as usize, height as usize));
        self.yuv.read_rgb8(rgb_source);
        let bitstream = self
            .encoder
            .encode(&self.yuv)
            .map_err(|e| format!("h264 encode failed: {e}"))?;
        self.annex_b.clear();
        bitstream.write_vec(&mut self.annex_b);
        let nals = split_annex_b(&self.annex_b);
        if nals.is_empty() {
            return Err("h264 encoder produced no NAL units".into());
        }

        let mut sample = Vec::with_capacity(self.annex_b.len());
        let mut is_sync = false;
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
                    if nal_type == 5 {
                        is_sync = true;
                    }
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
        self.samples.push(EncodedSample {
            bytes: sample,
            is_sync,
        });
        Ok(())
    }

    fn decode_frame_into(&mut self, jpeg: &[u8]) -> Result<(u32, u32, usize), String> {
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
        self.rgb.resize(len, 0);
        decoder
            .decode_into(&mut self.rgb)
            .map_err(|e| format!("jpeg decode failed: {e}"))?;
        Ok((width, height, len))
    }

    pub fn finish(self, loop_playback: bool) -> Result<Vec<u8>, String> {
        self.finish_with_audio(loop_playback, None)
    }

    fn finish_with_audio(
        self,
        loop_playback: bool,
        audio: Option<AudioTrack>,
    ) -> Result<Vec<u8>, String> {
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
        for (index, sample_bytes) in self.samples.into_iter().enumerate() {
            let sample = Mp4Sample {
                start_time: index as u64 * TICKS_PER_FRAME as u64,
                duration: TICKS_PER_FRAME,
                rendering_offset: 0,
                is_sync: sample_bytes.is_sync,
                bytes: sample_bytes.bytes.into(),
            };
            writer.write_sample(1, &sample).map_err(mp4_err)?;
        }
        if let Some(audio) = audio {
            let config = TrackConfig {
                track_type: TrackType::Audio,
                timescale: audio.config.sample_rate,
                language: "und".into(),
                media_conf: MediaConfig::AacConfig(AacConfig {
                    bitrate: audio.config.bitrate,
                    profile: AudioObjectType::AacLowComplexity,
                    freq_index: audio_freq_index(audio.config.sample_rate)?,
                    chan_conf: audio_channel_config(audio.config.channels)?,
                }),
            };
            writer.add_track(&config).map_err(mp4_err)?;
            let mut start_time = 0u64;
            for frame in audio.frames {
                let sample = Mp4Sample {
                    start_time,
                    duration: frame.samples,
                    rendering_offset: 0,
                    is_sync: true,
                    bytes: frame.bytes.into(),
                };
                writer.write_sample(2, &sample).map_err(mp4_err)?;
                start_time = start_time
                    .checked_add(u64::from(frame.samples))
                    .ok_or("audio track duration overflows")?;
            }
        }
        writer.write_end().map_err(mp4_err)?;
        let bytes = writer.into_writer().into_inner();
        if loop_playback {
            inject_loop_metadata(bytes)
        } else {
            Ok(bytes)
        }
    }
}

fn validate_params(params: &EncodeParams) -> Result<(), String> {
    let EncodeParams {
        width,
        height,
        fps,
        quality,
    } = params;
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
    if !quality.is_finite() || !(MIN_QUALITY..=MAX_QUALITY).contains(quality) {
        return Err(format!(
            "quality must be finite and in {MIN_QUALITY}..={MAX_QUALITY}, got {quality}"
        ));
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

fn bitrate_for(width: u32, height: u32, fps: u32, quality: f32) -> u32 {
    let pixels_per_second = u64::from(width)
        .saturating_mul(u64::from(height))
        .saturating_mul(u64::from(fps)) as f64;
    let bits_per_pixel_per_frame =
        MIN_BPPPF + BPPPF_SLOPE * (f64::from(quality) - f64::from(MIN_QUALITY));
    let bitrate = pixels_per_second * bits_per_pixel_per_frame;
    bitrate
        .clamp(f64::from(MIN_BITRATE_BPS), f64::from(u32::MAX))
        .round() as u32
}

fn encoder_config(params: &EncodeParams) -> EncoderConfig {
    let bitrate = bitrate_for(params.width, params.height, params.fps, params.quality);
    EncoderConfig::new()
        .skip_frames(false)
        .max_frame_rate(FrameRate::from_hz(params.fps as f32))
        .bitrate(BitRate::from_bps(bitrate))
        // Keep single-slice Medium: OpenH264's multi-slice threading can
        // corrupt frames, and low complexity loses quality.
        .rate_control_mode(RateControlMode::Bitrate)
}

fn prune_idle_sessions(sessions: &mut HashMap<u32, EncodeSession>, now: Instant) {
    sessions.retain(|_, session| {
        now.saturating_duration_since(session.last_used) <= SESSION_IDLE_TIMEOUT
    });
}

fn mp4_box(kind: &[u8; 4], content: &[u8]) -> Vec<u8> {
    let size = 8 + content.len();
    let mut out = Vec::with_capacity(size);
    out.extend_from_slice(&(size as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(content);
    out
}

fn loop_udta_box() -> Vec<u8> {
    let mut keys_content = Vec::new();
    keys_content.extend_from_slice(&0u32.to_be_bytes()); // version and flags
    keys_content.extend_from_slice(&1u32.to_be_bytes()); // entry count
    keys_content.extend_from_slice(&((8 + b"loop".len()) as u32).to_be_bytes());
    keys_content.extend_from_slice(b"mdta");
    keys_content.extend_from_slice(b"loop");
    let keys = mp4_box(b"keys", &keys_content);

    let mut data_content = Vec::new();
    data_content.extend_from_slice(&1u32.to_be_bytes()); // UTF-8 text
    data_content.extend_from_slice(&0u32.to_be_bytes()); // locale
    data_content.push(b'1');
    let data = mp4_box(b"data", &data_content);

    let mut item = Vec::new();
    item.extend_from_slice(&((8 + data.len()) as u32).to_be_bytes());
    item.extend_from_slice(&1u32.to_be_bytes()); // key index
    item.extend_from_slice(&data);
    let ilst = mp4_box(b"ilst", &item);

    let mut hdlr_content = Vec::new();
    hdlr_content.extend_from_slice(&0u32.to_be_bytes()); // version and flags
    hdlr_content.extend_from_slice(&0u32.to_be_bytes()); // pre-defined
    hdlr_content.extend_from_slice(b"mdta");
    hdlr_content.extend_from_slice(&[0u8; 12]); // reserved
    hdlr_content.push(0); // empty name
    let hdlr = mp4_box(b"hdlr", &hdlr_content);

    let mut meta_content = Vec::new();
    meta_content.extend_from_slice(&0u32.to_be_bytes()); // version and flags
    meta_content.extend_from_slice(&hdlr);
    meta_content.extend_from_slice(&keys);
    meta_content.extend_from_slice(&ilst);
    let meta = mp4_box(b"meta", &meta_content);

    let mut udta_content = Vec::new();
    udta_content.extend_from_slice(&12u32.to_be_bytes());
    udta_content.extend_from_slice(b"LOOP");
    udta_content.extend_from_slice(&0u32.to_be_bytes());
    udta_content.extend_from_slice(&meta);
    mp4_box(b"udta", &udta_content)
}

fn inject_loop_metadata(mut bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    let len = bytes.len();
    let mut offset = 0usize;
    let mut moov = None;
    while offset < len {
        let remaining = len - offset;
        if remaining < 8 {
            return Err("malformed MP4: truncated box header".into());
        }
        let size32 = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]);
        let (header_size, box_size) = if size32 == 1 {
            if remaining < 16 {
                return Err("malformed MP4: truncated extended box header".into());
            }
            let size64 = u64::from_be_bytes([
                bytes[offset + 8],
                bytes[offset + 9],
                bytes[offset + 10],
                bytes[offset + 11],
                bytes[offset + 12],
                bytes[offset + 13],
                bytes[offset + 14],
                bytes[offset + 15],
            ]);
            if size64 < 16 {
                return Err("malformed MP4: extended box size is too small".into());
            }
            (16usize, size64)
        } else if size32 == 0 {
            (8usize, remaining as u64)
        } else if size32 < 8 {
            return Err("malformed MP4: box size is too small".into());
        } else {
            (8usize, u64::from(size32))
        };
        if box_size < header_size as u64 || box_size > remaining as u64 {
            return Err("malformed MP4: box extends past end of file".into());
        }
        if &bytes[offset + 4..offset + 8] == b"moov" {
            if moov.is_some() {
                return Err("malformed MP4: multiple moov boxes".into());
            }
            moov = Some((offset, box_size as usize, header_size));
        }
        offset += box_size as usize;
    }
    let (start, size, header_size) = moov.ok_or("malformed MP4: missing moov box")?;
    if start + size != len {
        return Err("malformed MP4: moov box must be the last top-level box".into());
    }
    let udta = loop_udta_box();
    let new_size = size
        .checked_add(udta.len())
        .ok_or("malformed MP4: moov box size overflows")?;
    if header_size == 8 {
        let size32 = u32::try_from(new_size)
            .map_err(|_| "malformed MP4: moov box is too large".to_string())?;
        bytes[start..start + 4].copy_from_slice(&size32.to_be_bytes());
    } else {
        let size64 = u64::try_from(new_size)
            .map_err(|_| "malformed MP4: moov box is too large".to_string())?;
        bytes[start + 8..start + 16].copy_from_slice(&size64.to_be_bytes());
    }
    bytes.extend_from_slice(&udta);
    Ok(bytes)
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
        EncodeParams {
            width,
            height,
            fps,
            quality: DEFAULT_QUALITY,
        }
    }

    #[test]
    fn bitrate_for_defaults_to_legacy_rate_and_scales_with_quality() {
        assert!((bitrate_for(1920, 1072, 30, 0.5) as i64 - 6_174_720).abs() <= 2);
        assert!((bitrate_for(1920, 1072, 30, 0.1) as i64 - 1_234_944).abs() <= 2);
        assert!((bitrate_for(1920, 1072, 30, 1.0) as i64 - 12_349_440).abs() <= 2);
        assert_eq!(bitrate_for(16, 16, 30, 0.5), MIN_BITRATE_BPS);
    }

    #[test]
    fn non_finite_quality_is_rejected() {
        for quality in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let err = match VideoEncoder::new(&EncodeParams {
                width: 16,
                height: 16,
                fps: 30,
                quality,
            }) {
                Ok(_) => panic!("non-finite quality must fail"),
                Err(err) => err,
            };
            assert!(err.contains("quality"), "names quality: {err}");
        }
    }

    #[test]
    fn three_frames_round_trip() {
        let mut encoder = VideoEncoder::new(&params(16, 16, 30)).expect("create encoder");
        for _ in 0..3 {
            encoder.push_jpeg(FRAME_16X16).expect("push frame");
        }
        let bytes = encoder.finish(false).expect("finish");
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
        let err = encoder
            .finish(false)
            .expect_err("finish without frames must fail");
        assert!(
            err.contains("cannot finish video with no frames"),
            "readable error: {err}"
        );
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
    fn percent_encoded_path_round_trips() {
        let encoded = "%2Ftmp%2FMy%20Videos%2FCaf%C3%A9%20%E6%BC%A2%E5%AD%97.mp4";
        assert_eq!(percent_decode(encoded), "/tmp/My Videos/Café 漢字.mp4");
    }

    #[test]
    fn unknown_session_is_readable_error() {
        let app = mock_app();
        let webview = webview(&app);
        let baseline = sessions_len(&app);
        let id = start_session(&webview, 16, 16, 30, None);
        assert_eq!(sessions_len(&app), baseline + 1);

        call(
            &webview,
            "video_encode_abort",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            None,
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
            Some("0"),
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

    fn encoded_video(loop_playback: bool) -> Vec<u8> {
        let mut encoder = VideoEncoder::new(&params(16, 16, 30)).expect("create encoder");
        for _ in 0..2 {
            encoder.push_jpeg(FRAME_16X16).expect("push frame");
        }
        encoder.finish(loop_playback).expect("finish")
    }

    fn sample_bytes(mp4: Vec<u8>) -> Vec<Vec<u8>> {
        let size = mp4.len() as u64;
        let mut reader = mp4::Mp4Reader::read_header(Cursor::new(mp4), size).expect("parse mp4");
        let track_id = reader
            .tracks()
            .values()
            .next()
            .expect("video track")
            .track_id();
        let count = reader.sample_count(track_id).expect("sample count");
        (1..=count)
            .map(|index| {
                reader
                    .read_sample(track_id, index)
                    .expect("read sample")
                    .expect("sample exists")
                    .bytes
                    .to_vec()
            })
            .collect()
    }

    const LOOP_ATOM: &[u8] = b"\x00\x00\x00\x0cLOOP\x00\x00\x00\x00";
    const LOOP_KEYS_BOX: &[u8] =
        b"\x00\x00\x00\x1ckeys\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00\x0cmdtaloop";
    const LOOP_ILST_BOX: &[u8] = b"\x00\x00\x00\x21ilst\x00\x00\x00\x19\x00\x00\x00\x01\x00\x00\x00\x11data\x00\x00\x00\x01\x00\x00\x00\x001";

    #[test]
    fn finish_writes_loop_metadata_atom() {
        let bytes = encoded_video(true);
        for expected in [LOOP_ATOM, LOOP_KEYS_BOX, LOOP_ILST_BOX] {
            assert!(
                bytes
                    .windows(expected.len())
                    .any(|window| window == expected),
                "missing expected metadata bytes: {expected:?}"
            );
        }
        let samples = sample_bytes(bytes);
        assert_eq!(samples.len(), 2);
        assert!(samples.iter().all(|sample| !sample.is_empty()));
    }

    #[test]
    fn finish_without_loop_writes_no_loop_metadata() {
        let bytes = encoded_video(false);
        for forbidden in [b"udta".as_slice(), b"LOOP", b"mdta"] {
            assert!(
                !bytes
                    .windows(forbidden.len())
                    .any(|window| window == forbidden),
                "unexpected metadata bytes: {forbidden:?}"
            );
        }
        assert_eq!(sample_bytes(bytes).len(), 2);
    }

    #[test]
    fn loop_metadata_preserves_sample_bytes() {
        assert_eq!(
            sample_bytes(encoded_video(true)),
            sample_bytes(encoded_video(false))
        );
    }

    #[test]
    fn marks_later_idr_samples_as_sync() {
        let mut encoder = VideoEncoder::new(&params(16, 16, 30)).expect("create encoder");
        encoder.push_jpeg(FRAME_16X16).expect("push first frame");
        encoder.encoder.force_intra_frame();
        encoder.push_jpeg(FRAME_16X16).expect("push second frame");
        let bytes = encoder.finish(false).expect("finish");
        let size = bytes.len() as u64;
        let mut reader = mp4::Mp4Reader::read_header(Cursor::new(bytes), size).expect("parse mp4");
        let track_id = reader
            .tracks()
            .values()
            .next()
            .expect("video track")
            .track_id();
        let first = reader
            .read_sample(track_id, 1)
            .expect("read first sample")
            .expect("first sample");
        let second = reader
            .read_sample(track_id, 2)
            .expect("read second sample")
            .expect("second sample");
        assert!(first.is_sync);
        assert!(second.is_sync, "forced IDR sample must be marked sync");
    }

    #[test]
    fn video_encode_start_rejects_invalid_quality() {
        let app = mock_app();
        let webview = webview(&app);
        let baseline = sessions_len(&app);

        for quality in [0.05, 2.0] {
            let err = call(
                &webview,
                "video_encode_start",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "width": 16,
                    "height": 16,
                    "fps": 30,
                    "quality": quality,
                })),
                None,
                None,
                None,
            )
            .expect_err("invalid quality must fail");
            assert!(err.contains("quality"), "names quality: {err}");
            assert_eq!(sessions_len(&app), baseline, "failed start must not leak");
        }

        let default_id = start_session(&webview, 16, 16, 30, None);
        let mid_id = start_session(&webview, 16, 16, 30, Some(0.5));
        assert_eq!(sessions_len(&app), baseline + 2);
        assert_ne!(default_id, mid_id);
    }

    #[test]
    fn finish_header_enables_loop_metadata() {
        let app = mock_app();
        let webview = webview(&app);
        let dir = tempfile::tempdir().expect("temp dir");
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
        let path = dir.path().join("loop.mp4");
        call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(path.to_string_lossy().as_ref()),
            Some("1"),
        )
        .expect("finish with loop header should succeed");
        let bytes = std::fs::read(path).expect("read mp4");
        assert!(bytes
            .windows(LOOP_ATOM.len())
            .any(|window| window == LOOP_ATOM));
    }

    #[test]
    fn finish_without_loop_header_omits_loop_metadata() {
        let app = mock_app();
        let webview = webview(&app);
        let dir = tempfile::tempdir().expect("temp dir");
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
        let path = dir.path().join("plain.mp4");
        call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(path.to_string_lossy().as_ref()),
            None,
        )
        .expect("finish without loop header should succeed");
        let bytes = std::fs::read(path).expect("read mp4");
        assert!(!bytes
            .windows(LOOP_ATOM.len())
            .any(|window| window == LOOP_ATOM));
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
    }

    #[test]
    fn finish_rejects_invalid_loop_header() {
        let app = mock_app();
        let webview = webview(&app);
        let dir = tempfile::tempdir().expect("temp dir");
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
        let path = dir.path().join("invalid.mp4");
        let err = call(
            &webview,
            "video_encode_finish",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some(path.to_string_lossy().as_ref()),
            Some("loop"),
        )
        .expect_err("invalid loop header must fail");
        assert!(err.contains(LOOP_HEADER), "names header: {err}");
        assert!(!path.exists(), "invalid finish must not write a file");
    }

    #[test]
    fn unknown_session_frame_is_rejected() {
        let app = mock_app();
        let webview = webview(&app);
        let err = call(
            &webview,
            "video_encode_frame",
            tauri::ipc::InvokeBody::Raw(FRAME_16X16.to_vec()),
            Some(999),
            None,
            None,
        )
        .expect_err("unknown session must fail");
        assert!(err.contains("no encode session"), "readable error: {err}");
        assert!(err.contains("999"), "names session id: {err}");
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
    fn audio_command_requires_valid_config_header() {
        let app = mock_app();
        let webview = webview(&app);
        let id = start_session(&webview, 16, 16, 30, None);
        let body = || audio_body(&[(1024, b"frame-0".as_slice())]);

        let err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(body()),
            Some(id),
            None,
        )
        .expect_err("missing audio header must fail");
        assert!(err.contains(AUDIO_HEADER), "names header: {err}");

        for bad in [
            "48000/2",
            "44100/2/192000",
            "48000/3/192000",
            "48000/2/0",
            "48000/2/abc",
        ] {
            let err = call_audio(
                &webview,
                tauri::ipc::InvokeBody::Raw(body()),
                Some(id),
                Some(bad),
            )
            .expect_err("invalid audio header must fail");
            assert!(err.contains(AUDIO_HEADER), "names header for {bad}: {err}");
        }

        let err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect_err("non-raw audio body must fail");
        assert!(err.contains("raw"), "readable error: {err}");

        let err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(vec![0, 0, 0, 1, 0, 0]),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect_err("truncated audio body must fail");
        assert!(err.contains("truncated"), "readable error: {err}");

        let mut trailing = body();
        trailing.push(0);
        let err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(trailing),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect_err("trailing bytes must fail");
        assert!(err.contains("trailing"), "readable error: {err}");

        let bytes = finish_to_bytes(&webview, id, "video-only.mp4");
        let size = bytes.len() as u64;
        let reader = mp4::Mp4Reader::read_header(Cursor::new(bytes), size).expect("parse mp4");
        assert_eq!(
            reader.tracks().len(),
            1,
            "failed audio calls must not add a track"
        );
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
    fn audio_command_rejects_unknown_session() {
        let app = mock_app();
        let webview = webview(&app);
        let mut err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(audio_body(&[(1024, b"frame-0".as_slice())])),
            Some(999),
            Some("48000/2/192000"),
        )
        .expect_err("unknown session must fail");
        assert!(err.contains("no encode session"), "readable error: {err}");
        assert!(err.contains("999"), "names session id: {err}");

        err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(999),
            Some("bad"),
        )
        .expect_err("unknown session must fail before body or header parsing");
        assert!(err.contains("no encode session"), "readable error: {err}");

        let id = start_session(&webview, 16, 16, 30, None);
        call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(audio_body(&[(1024, b"frame-0".as_slice())])),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect("push audio");
        call(
            &webview,
            "video_encode_abort",
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(id),
            None,
            None,
        )
        .expect("abort should succeed");
        let err = call_audio(
            &webview,
            tauri::ipc::InvokeBody::Raw(audio_body(&[(1024, b"frame-0".as_slice())])),
            Some(id),
            Some("48000/2/192000"),
        )
        .expect_err("audio after abort must fail");
        assert!(err.contains("no encode session"), "readable error: {err}");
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
