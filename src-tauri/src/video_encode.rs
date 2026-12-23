use std::io::Cursor;

use mp4::{
    AvcConfig, FourCC, MediaConfig, Mp4Config, Mp4Sample, Mp4Writer, TrackConfig, TrackType,
};
use openh264::encoder::Encoder;
use openh264::formats::{RgbSliceU8, YUVBuffer};
use zune_jpeg::zune_core::bytestream::ZCursor;
use zune_jpeg::JpegDecoder;

const MAX_WIDTH: u32 = 3840;
const MAX_HEIGHT: u32 = 2160;
const MAX_FPS: u32 = 1000;
const TICKS_PER_FRAME: u32 = 1000;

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
        let encoder = Encoder::new().map_err(|e| format!("failed to create h264 encoder: {e}"))?;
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

fn mp4_err(e: mp4::Error) -> String {
    format!("mp4 write failed: {e}")
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
