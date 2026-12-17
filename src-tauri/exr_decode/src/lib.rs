use exr::image::read::read_first_rgba_layer_from_file;
use exr::prelude::f16;
use rayon::prelude::*;
use std::path::Path;

/// Decodes the first RGBA layer of an EXR file and returns a little-endian
/// binary frame: 12-byte header `(width, height, channels = 4)` followed by
/// `width * height * 4` RGBA16F samples.
pub fn decode_exr_frame(path: &Path, max_size: u32) -> Result<Vec<u8>, String> {
    if max_size == 0 {
        return Err("max_size must be greater than 0".to_string());
    }
    let image = decode_rgba16f(path)?;
    let (out_width, out_height) = target_size(image.width, image.height, max_size)?;
    let pixels = if out_width == image.width && out_height == image.height {
        image.pixels
    } else {
        shrink_box(&image, out_width, out_height)
    };

    let mut frame = vec![0_u8; 12 + pixels.len() * 8];
    frame[0..4].copy_from_slice(&(out_width as u32).to_le_bytes());
    frame[4..8].copy_from_slice(&(out_height as u32).to_le_bytes());
    frame[8..12].copy_from_slice(&4_u32.to_le_bytes());
    write_pixel_bytes(&pixels, &mut frame[12..]);
    Ok(frame)
}

fn write_pixel_bytes(pixels: &[[u16; 4]], out: &mut [u8]) {
    assert_eq!(out.len(), pixels.len() * 8);
    #[cfg(target_endian = "little")]
    {
        // SAFETY: `[u16; 4]` is 8 tightly packed bytes with no padding, and on
        // little-endian targets that memory already matches RGBA16F LE bytes.
        let raw = unsafe { std::slice::from_raw_parts(pixels.as_ptr().cast::<u8>(), out.len()) };
        out.copy_from_slice(raw);
    }
    #[cfg(not(target_endian = "little"))]
    {
        for (slot, pixel) in out.chunks_exact_mut(8).zip(pixels) {
            for (bytes, value) in slot.chunks_exact_mut(2).zip(pixel) {
                bytes.copy_from_slice(&value.to_le_bytes());
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RgbaHalf {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<[u16; 4]>,
}

fn decode_rgba16f(path: &Path) -> Result<RgbaHalf, String> {
    let image = read_first_rgba_layer_from_file(
        path,
        |size, _channels| RgbaHalf {
            width: size.width(),
            height: size.height(),
            pixels: vec![[0u16; 4]; size.width() * size.height()],
        },
        |image, position, (r, g, b, a): (f16, f16, f16, f16)| {
            // three's EXRLoader writes rows at height - 1 - true_y; match that.
            let y = image.height - 1 - position.y();
            let index = y * image.width + position.x();
            image.pixels[index] = [r.to_bits(), g.to_bits(), b.to_bits(), a.to_bits()];
        },
    )
    .map_err(|error| format!("failed to decode EXR {}: {error}", path.display()))?;
    Ok(image.layer_data.channel_data.pixels)
}

pub(crate) fn target_size(
    width: usize,
    height: usize,
    max_size: u32,
) -> Result<(usize, usize), String> {
    if max_size == 0 {
        return Err("max_size must be greater than 0".to_string());
    }
    let max_size = max_size as usize;
    let longest = width.max(height);
    if longest <= max_size {
        return Ok((width, height));
    }
    if width >= height {
        let scaled = (height as f64 * max_size as f64 / width as f64).round() as usize;
        Ok((max_size, scaled.max(1)))
    } else {
        let scaled = (width as f64 * max_size as f64 / height as f64).round() as usize;
        Ok((scaled.max(1), max_size))
    }
}

pub(crate) fn shrink_box(image: &RgbaHalf, out_width: usize, out_height: usize) -> Vec<[u16; 4]> {
    let src_width = image.width;
    let src_height = image.height;
    let mut output = vec![[0u16; 4]; out_width * out_height];

    output
        .par_chunks_mut(out_width)
        .enumerate()
        .for_each(|(out_y, row)| {
            let y_start = out_y * src_height / out_height;
            let y_end = (((out_y + 1) * src_height / out_height).max(y_start + 1)).min(src_height);

            for (out_x, target) in row.iter_mut().enumerate() {
                let x_start = out_x * src_width / out_width;
                let x_end = (((out_x + 1) * src_width / out_width).max(x_start + 1)).min(src_width);
                let mut sum = [0.0_f32; 4];
                let mut count = 0.0_f32;

                for y in y_start..y_end {
                    let src_row = &image.pixels[y * src_width..(y + 1) * src_width];
                    for pixel in &src_row[x_start..x_end] {
                        for channel in 0..4 {
                            sum[channel] += f16::from_bits(pixel[channel]).to_f32();
                        }
                        count += 1.0;
                    }
                }

                for channel in 0..4 {
                    target[channel] = f16::from_f32(sum[channel] / count).to_bits();
                }
            }
        });

    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use exr::prelude::f16;
    use std::fs;
    use std::path::PathBuf;

    fn fixture() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/exr/tiny_4x2.exr")
    }

    fn half_bits(value: f32) -> u16 {
        f16::from_f32(value).to_bits()
    }

    fn header_and_samples(bytes: &[u8]) -> ((u32, u32, u32), Vec<[u16; 4]>) {
        let header = (
            u32::from_le_bytes(bytes[0..4].try_into().unwrap()),
            u32::from_le_bytes(bytes[4..8].try_into().unwrap()),
            u32::from_le_bytes(bytes[8..12].try_into().unwrap()),
        );
        let samples = bytes[12..]
            .chunks_exact(8)
            .map(|pixel| {
                [
                    u16::from_le_bytes(pixel[0..2].try_into().unwrap()),
                    u16::from_le_bytes(pixel[2..4].try_into().unwrap()),
                    u16::from_le_bytes(pixel[4..6].try_into().unwrap()),
                    u16::from_le_bytes(pixel[6..8].try_into().unwrap()),
                ]
            })
            .collect();
        (header, samples)
    }

    #[test]
    fn decodes_fixture_frame_with_rgba16f_header_and_alpha() {
        let bytes = decode_exr_frame(&fixture(), u32::MAX).expect("decode fixture");
        assert_eq!(bytes.len(), 12 + 4 * 2 * 8);
        let (header, samples) = header_and_samples(&bytes);
        assert_eq!(header, (4, 2, 4));
        assert_eq!(samples.len(), 8);
        for pixel in &samples {
            assert_eq!(pixel[3], 0x3C00, "alpha half bits filled to 1.0");
        }
        // Vertically flipped to match three's EXRLoader: top row is file y=1,
        // so pixel (0,0) = (1,2,3) and pixel (3,1) = (4,1,5).
        assert_eq!(
            samples[0],
            [half_bits(1.0), half_bits(2.0), half_bits(3.0), 0x3C00]
        );
        assert_eq!(
            samples[7],
            [half_bits(4.0), half_bits(1.0), half_bits(5.0), 0x3C00]
        );
    }

    #[test]
    fn no_shrink_when_max_size_covers_longest_side() {
        assert_eq!(target_size(4, 2, 4).unwrap(), (4, 2));
        assert_eq!(target_size(4, 2, u32::MAX).unwrap(), (4, 2));
        let bytes = decode_exr_frame(&fixture(), 4).expect("decode fixture at native size");
        assert_eq!(bytes.len(), 12 + 4 * 2 * 8);
    }

    #[test]
    fn shrink_aspect_ratio_rounds_shorter_side_with_minimum_one() {
        assert_eq!(target_size(4, 2, 2).unwrap(), (2, 1));
        assert_eq!(target_size(2, 4, 2).unwrap(), (1, 2));
        assert_eq!(target_size(7500, 7500, 2048).unwrap(), (2048, 2048));
        assert_eq!(target_size(3, 7, 4).unwrap(), (2, 4));
        assert_eq!(target_size(1, 100, 2).unwrap(), (1, 2));
    }

    #[test]
    fn zero_max_size_is_rejected() {
        assert!(target_size(4, 2, 0).is_err());
        assert!(decode_exr_frame(&fixture(), 0).is_err());
    }

    #[test]
    fn shrink_box_averages_blocks_in_f32() {
        let mut pixels = Vec::with_capacity(16);
        for y in 0..4_u16 {
            for x in 0..4_u16 {
                pixels.push([
                    half_bits((x + 1) as f32),
                    half_bits((y + 1) as f32),
                    half_bits(2.0),
                    0x3C00,
                ]);
            }
        }
        let image = RgbaHalf {
            width: 4,
            height: 4,
            pixels,
        };
        let shrunk = shrink_box(&image, 2, 2);
        assert_eq!(shrunk.len(), 4);
        // Top-left block covers x in 1..=2, y in 1..=2: mean (1.5, 1.5, 2.0, 1.0).
        assert_eq!(
            shrunk[0],
            [half_bits(1.5), half_bits(1.5), half_bits(2.0), 0x3C00]
        );
        // Bottom-right block covers x in 3..=4, y in 3..=4: mean (3.5, 3.5, 2.0, 1.0).
        assert_eq!(
            shrunk[3],
            [half_bits(3.5), half_bits(3.5), half_bits(2.0), 0x3C00]
        );
    }

    #[test]
    #[should_panic]
    fn rejects_mismatched_output_length() {
        write_pixel_bytes(&[[0u16; 4]], &mut [0u8; 7]);
    }

    #[test]
    fn decode_exr_frame_shrinks_fixture() {
        let bytes = decode_exr_frame(&fixture(), 2).expect("shrunk decode");
        let (header, samples) = header_and_samples(&bytes);
        assert_eq!(header, (2, 1, 4));
        assert_eq!(bytes.len(), 12 + 2 * 1 * 8);
        // Each output pixel averages a 2x2 block (4x2 -> 2x1 scales both axes).
        // (0,0),(1,0),(0,1),(1,1) -> (1.5, 1.5, 3.0, 1.0)
        assert_eq!(
            samples[0],
            [half_bits(1.5), half_bits(1.5), half_bits(3.0), 0x3C00]
        );
        // (2,0),(3,0),(2,1),(3,1) -> (3.5, 1.5, 5.0, 1.0)
        assert_eq!(
            samples[1],
            [half_bits(3.5), half_bits(1.5), half_bits(5.0), 0x3C00]
        );
    }

    #[test]
    fn missing_path_returns_err() {
        let missing = Path::new(env!("CARGO_MANIFEST_DIR")).join("does-not-exist.exr");
        let error = decode_exr_frame(&missing, 2048).unwrap_err();
        assert!(!error.is_empty());
    }

    #[test]
    fn corrupt_file_returns_err_without_panic() {
        let corrupt = std::env::temp_dir().join(format!(
            "usdbee_exr_decode_corrupt_{}.exr",
            std::process::id()
        ));
        fs::write(&corrupt, b"not an exr file").expect("write corrupt fixture");
        let result = decode_exr_frame(&corrupt, 2048);
        let _ = fs::remove_file(&corrupt);
        let error = result.unwrap_err();
        assert!(!error.is_empty());
    }
}
