use exr::image::read::{read_first_flat_layer_from_file, read_first_rgba_layer_from_file};
use exr::image::FlatSamples;
use exr::prelude::f16;
use std::path::Path;
use std::sync::OnceLock;

const ALPHA_ONE: u16 = 0x3C00;
const MAX_EXR_PIXELS: usize = 64 * 1024 * 1024;
// Old helper's f32 pixel counter stops advancing once it reaches 2^24.
const F32_EXACT_INTEGER_LIMIT: usize = 1 << 24;

/// Decodes the first RGBA layer of an EXR file and returns a little-endian
/// binary frame: 12-byte header `(width, height, channels = 4)` followed by
/// `width * height * 4` RGBA16F samples.
pub fn decode_exr_frame(path: &Path, max_size: u32) -> Result<Vec<u8>, String> {
    if max_size == 0 {
        return Err("max_size must be greater than 0".to_string());
    }
    if let Some(planar) = decode_planar_strict(path)? {
        return decode_planar_frame(&planar, max_size);
    }
    decode_rgba_frame(path, max_size)
}

struct Planar {
    width: usize,
    height: usize,
    r: Vec<f16>,
    g: Vec<f16>,
    b: Vec<f16>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RgbaHalf {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<[u16; 4]>,
}

fn decode_planar_strict(path: &Path) -> Result<Option<Planar>, String> {
    precheck_exr_dimensions(path)?;
    let image = read_first_flat_layer_from_file(path)
        .map_err(|error| format!("failed to decode EXR {}: {error}", path.display()))?;
    let layer = image.layer_data;
    let width = layer.size.width();
    let height = layer.size.height();
    let expected = validate_dimensions(width, height)
        .map_err(|error| format!("failed to decode EXR {}: {error}", path.display()))?;
    if layer.channel_data.list.len() != 3 {
        return Ok(None);
    }
    let mut r = None;
    let mut g = None;
    let mut b = None;
    for channel in layer.channel_data.list {
        let target = if channel.name.eq("R") {
            &mut r
        } else if channel.name.eq("G") {
            &mut g
        } else if channel.name.eq("B") {
            &mut b
        } else {
            return Ok(None);
        };
        if target.is_some() {
            return Ok(None);
        }
        let FlatSamples::F16(samples) = channel.sample_data else {
            return Ok(None);
        };
        if samples.len() != expected {
            return Ok(None);
        }
        *target = Some(samples);
    }
    match (r, g, b) {
        (Some(r), Some(g), Some(b)) => Ok(Some(Planar {
            width,
            height,
            r,
            g,
            b,
        })),
        _ => Ok(None),
    }
}

fn decode_planar_frame(planar: &Planar, max_size: u32) -> Result<Vec<u8>, String> {
    let (out_width, out_height) = target_size(planar.width, planar.height, max_size)?;
    let pixel_count = out_width
        .checked_mul(out_height)
        .ok_or_else(|| "output dimensions overflow".to_string())?;
    let packed_len = pixel_count
        .checked_mul(2)
        .ok_or_else(|| "output pixel count overflow".to_string())?;
    let frame_len = pixel_count
        .checked_mul(8)
        .and_then(|bytes| bytes.checked_add(12))
        .ok_or_else(|| "output frame size overflow".to_string())?;
    let mut frame = vec![0_u8; frame_len];
    write_header(&mut frame, out_width, out_height)?;
    if let Some(pixels) = frame_pixel_words(&mut frame) {
        fill_planar_pixels(planar, out_width, out_height, pixels);
        return Ok(frame);
    }
    let mut pixels = vec![0_u32; packed_len];
    fill_planar_pixels(planar, out_width, out_height, &mut pixels);
    write_packed_bytes(&pixels, &mut frame[12..])?;
    Ok(frame)
}

fn frame_pixel_words(frame: &mut [u8]) -> Option<&mut [u32]> {
    if frame.len() < 12 || !cfg!(target_endian = "little") {
        return None;
    }
    let pixel_bytes = &mut frame[12..];
    if !pixel_bytes.len().is_multiple_of(4) || !(pixel_bytes.as_ptr() as usize).is_multiple_of(4) {
        return None;
    }
    // SAFETY: the byte slice is 4-byte aligned and a multiple of four bytes
    // long, and every u32 bit pattern is valid. On little-endian targets each
    // u32's bytes match the packed RGBA16F LE layout. The slice borrows
    // frame's pixels, so the allocation stays owned by `frame`.
    Some(unsafe {
        std::slice::from_raw_parts_mut(
            pixel_bytes.as_mut_ptr().cast::<u32>(),
            pixel_bytes.len() / 4,
        )
    })
}

#[optimize(speed)]
fn fill_planar_pixels(planar: &Planar, out_width: usize, out_height: usize, pixels: &mut [u32]) {
    let r = half_bits_slice(&planar.r);
    let g = half_bits_slice(&planar.g);
    let b = half_bits_slice(&planar.b);
    let threads = worker_count(out_height);
    let rows_per_thread = out_height.div_ceil(threads);

    if out_width == planar.width && out_height == planar.height {
        let mut spawn_failed = false;
        {
            let mut rest = &mut *pixels;
            let mut y0 = 0_usize;
            std::thread::scope(|scope| {
                while !rest.is_empty() {
                    let rows = rows_per_thread.min(out_height - y0);
                    let (chunk, tail) = rest.split_at_mut(rows * out_width * 2);
                    let height = planar.height;
                    let spawned = std::thread::Builder::new()
                        .name(format!("exr-interleave-{y0}"))
                        .spawn_scoped(scope, move || {
                            interleave_rows_safe(r, g, b, out_width, height, y0, chunk)
                        });
                    if spawned.is_err() {
                        spawn_failed = true;
                        break;
                    }
                    rest = tail;
                    y0 += rows;
                }
            });
        }
        // If the OS refused a worker thread, finish all rows on this thread.
        if spawn_failed {
            interleave_rows_safe(r, g, b, out_width, planar.height, 0, pixels);
        }
    } else {
        let xs = axis_ranges(planar.width, out_width);
        let ys = axis_ranges(planar.height, out_height);
        let params = ShrinkParams {
            r,
            g,
            b,
            table: f16_table(),
            src_width: planar.width,
            src_height: planar.height,
            out_width,
            xs: &xs,
            ys: &ys,
        };
        let params = &params;
        let mut spawn_failed = false;
        {
            let mut rest = &mut *pixels;
            let mut oy0 = 0_usize;
            std::thread::scope(|scope| {
                while !rest.is_empty() {
                    let rows = rows_per_thread.min(out_height - oy0);
                    let (chunk, tail) = rest.split_at_mut(rows * out_width * 2);
                    let spawned = std::thread::Builder::new()
                        .name(format!("exr-shrink-{oy0}"))
                        .spawn_scoped(scope, move || shrink_rows_safe(params, oy0, chunk));
                    if spawned.is_err() {
                        spawn_failed = true;
                        break;
                    }
                    rest = tail;
                    oy0 += rows;
                }
            });
        }
        // If the OS refused a worker thread, finish all rows on this thread.
        if spawn_failed {
            shrink_rows_safe(params, 0, pixels);
        }
    }
}

#[optimize(speed)]
fn interleave_rows_safe(
    r: &[u16],
    g: &[u16],
    b: &[u16],
    width: usize,
    height: usize,
    y0: usize,
    dst: &mut [u32],
) {
    let alpha_hi = u32::from(ALPHA_ONE) << 16;
    let rows = dst.len() / (width * 2);
    let mut ly = 0_usize;
    while ly < rows {
        // three's EXRLoader writes source row y to output row height - 1 - y.
        let src_y = height - 1 - (y0 + ly);
        let base = src_y * width;
        let out = ly * width * 2;
        let mut x = 0_usize;
        while x + 1 < width {
            let idx = base + x;
            let o = out + x * 2;
            dst[o] = u32::from(r[idx]) | (u32::from(g[idx]) << 16);
            dst[o + 1] = u32::from(b[idx]) | alpha_hi;
            let idx = idx + 1;
            let o = o + 2;
            dst[o] = u32::from(r[idx]) | (u32::from(g[idx]) << 16);
            dst[o + 1] = u32::from(b[idx]) | alpha_hi;
            x += 2;
        }
        if x < width {
            let idx = base + x;
            let o = out + x * 2;
            dst[o] = u32::from(r[idx]) | (u32::from(g[idx]) << 16);
            dst[o + 1] = u32::from(b[idx]) | alpha_hi;
        }
        ly += 1;
    }
}

struct ShrinkParams<'a> {
    r: &'a [u16],
    g: &'a [u16],
    b: &'a [u16],
    table: &'a [f32; 65536],
    src_width: usize,
    src_height: usize,
    out_width: usize,
    xs: &'a [[usize; 2]],
    ys: &'a [[usize; 2]],
}

macro_rules! sum_source_range {
    ($r:expr, $g:expr, $b:expr, $table:expr, $base:expr, $start:expr, $end:expr, $s0:expr, $s1:expr, $s2:expr) => {{
        let mut x = $start;
        while x + 1 < $end {
            let idx = $base + x;
            $s0 += $table[usize::from($r[idx])];
            $s1 += $table[usize::from($g[idx])];
            $s2 += $table[usize::from($b[idx])];
            let idx = idx + 1;
            $s0 += $table[usize::from($r[idx])];
            $s1 += $table[usize::from($g[idx])];
            $s2 += $table[usize::from($b[idx])];
            x += 2;
        }
        if x < $end {
            let idx = $base + x;
            $s0 += $table[usize::from($r[idx])];
            $s1 += $table[usize::from($g[idx])];
            $s2 += $table[usize::from($b[idx])];
        }
    }};
}

#[optimize(speed)]
fn shrink_rows_safe(params: &ShrinkParams, oy0: usize, dst: &mut [u32]) {
    let alpha_hi = u32::from(ALPHA_ONE) << 16;
    let r = params.r;
    let g = params.g;
    let b = params.b;
    let table = params.table;
    let src_width = params.src_width;
    let src_last = params.src_height - 1;
    let out_width = params.out_width;
    let xs = params.xs;
    let ys = params.ys;
    let rows = dst.len() / (out_width * 2);
    let mut ly = 0_usize;
    while ly < rows {
        let oy = oy0 + ly;
        let [y_start, y_end] = ys[oy];
        let dst_row = &mut dst[ly * out_width * 2..(ly + 1) * out_width * 2];
        let mut ox = 0_usize;
        while ox + 1 < out_width {
            let [ax_s, ax_e] = xs[ox];
            let [bx_s, bx_e] = xs[ox + 1];
            let mut a0 = 0.0_f32;
            let mut a1 = 0.0_f32;
            let mut a2 = 0.0_f32;
            let mut b0 = 0.0_f32;
            let mut b1 = 0.0_f32;
            let mut b2 = 0.0_f32;
            let mut y = y_start;
            let mut base = (src_last - y_start) * src_width;
            while y < y_end {
                sum_source_range!(r, g, b, table, base, ax_s, ax_e, a0, a1, a2);
                sum_source_range!(r, g, b, table, base, bx_s, bx_e, b0, b1, b2);
                // One row up in the source image; the final wrap is never read.
                base = base.wrapping_sub(src_width);
                y += 1;
            }
            let count_a = shrink_count(y_start, y_end, ax_s, ax_e);
            let count_b = shrink_count(y_start, y_end, bx_s, bx_e);
            let o = ox * 2;
            // from_f32_const is bit-identical to from_f32 and skips F16C dispatch.
            let r16 = f16::from_f32_const(a0 / count_a).to_bits();
            let g16 = f16::from_f32_const(a1 / count_a).to_bits();
            let b16 = f16::from_f32_const(a2 / count_a).to_bits();
            dst_row[o] = u32::from(r16) | (u32::from(g16) << 16);
            dst_row[o + 1] = u32::from(b16) | alpha_hi;
            let r16 = f16::from_f32_const(b0 / count_b).to_bits();
            let g16 = f16::from_f32_const(b1 / count_b).to_bits();
            let b16 = f16::from_f32_const(b2 / count_b).to_bits();
            dst_row[o + 2] = u32::from(r16) | (u32::from(g16) << 16);
            dst_row[o + 3] = u32::from(b16) | alpha_hi;
            ox += 2;
        }
        while ox < out_width {
            let [x_start, x_end] = xs[ox];
            let mut s0 = 0.0_f32;
            let mut s1 = 0.0_f32;
            let mut s2 = 0.0_f32;
            let mut y = y_start;
            let mut base = (src_last - y_start) * src_width;
            while y < y_end {
                sum_source_range!(r, g, b, table, base, x_start, x_end, s0, s1, s2);
                base = base.wrapping_sub(src_width);
                y += 1;
            }
            let count = shrink_count(y_start, y_end, x_start, x_end);
            let r16 = f16::from_f32_const(s0 / count).to_bits();
            let g16 = f16::from_f32_const(s1 / count).to_bits();
            let b16 = f16::from_f32_const(s2 / count).to_bits();
            let o = ox * 2;
            dst_row[o] = u32::from(r16) | (u32::from(g16) << 16);
            dst_row[o + 1] = u32::from(b16) | alpha_hi;
            ox += 1;
        }
        ly += 1;
    }
}

fn shrink_count(y_start: usize, y_end: usize, x_start: usize, x_end: usize) -> f32 {
    let pixels = (y_end - y_start) * (x_end - x_start);
    pixels.min(F32_EXACT_INTEGER_LIMIT) as f32
}

fn decode_rgba_frame(path: &Path, max_size: u32) -> Result<Vec<u8>, String> {
    let image = decode_rgba16f(path)?;
    let (out_width, out_height) = target_size(image.width, image.height, max_size)?;
    let pixel_count = out_width
        .checked_mul(out_height)
        .ok_or_else(|| "output dimensions overflow".to_string())?;
    let frame_len = pixel_count
        .checked_mul(8)
        .and_then(|bytes| bytes.checked_add(12))
        .ok_or_else(|| "output frame size overflow".to_string())?;
    let pixels = if out_width == image.width && out_height == image.height {
        image.pixels
    } else {
        shrink_box(&image, out_width, out_height)
    };
    if pixels.len() != pixel_count {
        return Err(format!(
            "failed to decode EXR {}: output pixel count mismatch",
            path.display()
        ));
    }
    let mut frame = vec![0_u8; frame_len];
    write_header(&mut frame, out_width, out_height)?;
    write_pixel_bytes(&pixels, &mut frame[12..])?;
    Ok(frame)
}

fn decode_rgba16f(path: &Path) -> Result<RgbaHalf, String> {
    precheck_exr_dimensions(path)?;
    let image = read_first_rgba_layer_from_file(
        path,
        |size, _channels| {
            let width = size.width();
            let height = size.height();
            let pixels = width
                .checked_mul(height)
                .map(|count| vec![[0_u16; 4]; count])
                .unwrap_or_default();
            RgbaHalf {
                width,
                height,
                pixels,
            }
        },
        |image, position, (r, g, b, a): (f16, f16, f16, f16)| {
            // three's EXRLoader writes rows at height - 1 - true_y; match that.
            let y = image.height.saturating_sub(1).saturating_sub(position.y());
            let Some(index) = y
                .checked_mul(image.width)
                .and_then(|base| base.checked_add(position.x()))
            else {
                return;
            };
            if let Some(slot) = image.pixels.get_mut(index) {
                *slot = [r.to_bits(), g.to_bits(), b.to_bits(), a.to_bits()];
            }
        },
    )
    .map_err(|error| format!("failed to decode EXR {}: {error}", path.display()))?;
    let rgba = image.layer_data.channel_data.pixels;
    let expected = validate_dimensions(rgba.width, rgba.height)
        .map_err(|error| format!("failed to decode EXR {}: {error}", path.display()))?;
    if rgba.pixels.len() != expected {
        return Err(format!(
            "failed to decode EXR {}: decoded {} pixels, expected {expected}",
            path.display(),
            rgba.pixels.len()
        ));
    }
    Ok(rgba)
}

fn capped_pixel_count(width: usize, height: usize) -> Result<usize, String> {
    let pixels = validate_dimensions(width, height)?;
    if pixels > MAX_EXR_PIXELS {
        return Err(format!(
            "EXR dimensions {width}x{height} exceed the {} Mi pixel cap",
            MAX_EXR_PIXELS / (1024 * 1024)
        ));
    }
    Ok(pixels)
}

fn precheck_exr_dimensions(path: &Path) -> Result<(), String> {
    let meta = exr::meta::MetaData::read_from_file(path, false)
        .map_err(|error| format!("failed to decode EXR {}: {error}", path.display()))?;
    if meta.headers.is_empty() {
        return Err(format!(
            "failed to decode EXR {}: file contains no layers",
            path.display()
        ));
    }
    for header in &meta.headers {
        capped_pixel_count(header.layer_size.width(), header.layer_size.height())
            .map_err(|error| format!("failed to decode EXR {}: {error}", path.display()))?;
    }
    Ok(())
}

fn validate_dimensions(width: usize, height: usize) -> Result<usize, String> {
    if width == 0 || height == 0 {
        return Err("image dimensions must be non-zero".to_string());
    }
    width
        .checked_mul(height)
        .ok_or_else(|| "image dimensions overflow".to_string())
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
    let Some(pixel_count) = out_width.checked_mul(out_height) else {
        return Vec::new();
    };
    let mut output = vec![[0_u16; 4]; pixel_count];
    if out_width == 0 || out_height == 0 {
        return output;
    }
    let xs = axis_ranges(image.width, out_width);
    let ys = axis_ranges(image.height, out_height);
    let threads = worker_count(out_height);
    let rows_per_thread = out_height.div_ceil(threads);
    let mut spawn_failed = false;
    {
        let mut rest = output.as_mut_slice();
        let mut oy0 = 0_usize;
        std::thread::scope(|scope| {
            while !rest.is_empty() {
                let rows = rows_per_thread.min(out_height - oy0);
                let (chunk, tail) = rest.split_at_mut(rows * out_width);
                let xs = &xs;
                let ys = &ys;
                let spawned = std::thread::Builder::new()
                    .name(format!("exr-shrink-rgba-{oy0}"))
                    .spawn_scoped(scope, move || {
                        shrink_rows_rgba(image, out_width, oy0, chunk, xs, ys)
                    });
                if spawned.is_err() {
                    spawn_failed = true;
                    break;
                }
                rest = tail;
                oy0 += rows;
            }
        });
    }
    // If the OS refused a worker thread, finish all rows on this thread.
    if spawn_failed {
        shrink_rows_rgba(image, out_width, 0, &mut output, &xs, &ys);
    }
    output
}

#[optimize(speed)]
fn shrink_rows_rgba(
    image: &RgbaHalf,
    out_width: usize,
    oy0: usize,
    dst: &mut [[u16; 4]],
    xs: &[[usize; 2]],
    ys: &[[usize; 2]],
) {
    let rows = dst.len() / out_width;
    let mut ly = 0_usize;
    while ly < rows {
        let oy = oy0 + ly;
        let [y_start, y_end] = ys[oy];
        let row_dst = &mut dst[ly * out_width..(ly + 1) * out_width];
        let mut ox = 0_usize;
        while ox < out_width {
            let [x_start, x_end] = xs[ox];
            let mut sum = [0.0_f32; 4];
            let mut y = y_start;
            while y < y_end {
                let src_row = &image.pixels[y * image.width..(y + 1) * image.width];
                let mut x = x_start;
                while x < x_end {
                    let pixel = src_row[x];
                    let mut channel = 0_usize;
                    while channel < 4 {
                        sum[channel] += f16::from_bits(pixel[channel]).to_f32();
                        channel += 1;
                    }
                    x += 1;
                }
                y += 1;
            }
            let count = shrink_count(y_start, y_end, x_start, x_end);
            let mut out_pixel = [0_u16; 4];
            let mut channel = 0_usize;
            while channel < 4 {
                out_pixel[channel] = f16::from_f32(sum[channel] / count).to_bits();
                channel += 1;
            }
            row_dst[ox] = out_pixel;
            ox += 1;
        }
        ly += 1;
    }
}

fn axis_ranges(source: usize, target: usize) -> Vec<[usize; 2]> {
    let mut ranges = Vec::with_capacity(target);
    let mut index = 0_usize;
    while index < target {
        let start = ((index as u128 * source as u128) / target as u128) as usize;
        let end = (((index as u128 + 1) * source as u128) / target as u128) as usize;
        ranges.push([start, end.max(start + 1).min(source)]);
        index += 1;
    }
    ranges
}

fn worker_count(rows: usize) -> usize {
    std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(rows.max(1))
}

fn f16_table() -> &'static [f32; 65536] {
    static TABLE: OnceLock<Box<[f32; 65536]>> = OnceLock::new();
    TABLE
        .get_or_init(|| {
            Box::new(std::array::from_fn(|bits| {
                f16::from_bits(bits as u16).to_f32()
            }))
        })
        .as_ref()
}

fn half_bits_slice(samples: &[f16]) -> &[u16] {
    // SAFETY: half::f16 is repr(transparent) over u16, so the slice has the
    // same alignment, length, and bit values as [u16]. The cast is lossless.
    unsafe { std::slice::from_raw_parts(samples.as_ptr().cast::<u16>(), samples.len()) }
}

fn write_header(frame: &mut [u8], width: usize, height: usize) -> Result<(), String> {
    if frame.len() < 12 {
        return Err("frame buffer is smaller than the header".to_string());
    }
    if width > u32::MAX as usize || height > u32::MAX as usize {
        return Err("output dimension exceeds u32".to_string());
    }
    frame[0..4].copy_from_slice(&(width as u32).to_le_bytes());
    frame[4..8].copy_from_slice(&(height as u32).to_le_bytes());
    frame[8..12].copy_from_slice(&4_u32.to_le_bytes());
    Ok(())
}

fn write_packed_bytes(pixels: &[u32], out: &mut [u8]) -> Result<(), String> {
    let expected = pixels
        .len()
        .checked_mul(4)
        .ok_or_else(|| "pixel byte count overflow".to_string())?;
    if out.len() != expected {
        return Err(format!(
            "mismatched frame length: expected {expected} bytes, got {}",
            out.len()
        ));
    }
    #[cfg(target_endian = "little")]
    {
        // SAFETY: u32 has no padding and on little-endian targets its bytes
        // already match the packed RGBA16F LE layout. u8 has alignment 1.
        let raw = unsafe { std::slice::from_raw_parts(pixels.as_ptr().cast::<u8>(), expected) };
        out.copy_from_slice(raw);
    }
    #[cfg(not(target_endian = "little"))]
    {
        write_packed_bytes_portable(pixels, out)?;
    }
    Ok(())
}

#[cfg(any(not(target_endian = "little"), test))]
fn write_packed_bytes_portable(pixels: &[u32], out: &mut [u8]) -> Result<(), String> {
    let expected = pixels
        .len()
        .checked_mul(4)
        .ok_or_else(|| "pixel byte count overflow".to_string())?;
    if out.len() != expected {
        return Err(format!(
            "mismatched frame length: expected {expected} bytes, got {}",
            out.len()
        ));
    }
    for (word, slot) in pixels.iter().zip(out.chunks_exact_mut(4)) {
        let low = (*word & 0xFFFF) as u16;
        let high = (*word >> 16) as u16;
        slot[0..2].copy_from_slice(&low.to_le_bytes());
        slot[2..4].copy_from_slice(&high.to_le_bytes());
    }
    Ok(())
}

fn write_pixel_bytes(pixels: &[[u16; 4]], out: &mut [u8]) -> Result<(), String> {
    let expected = pixels
        .len()
        .checked_mul(8)
        .ok_or_else(|| "pixel byte count overflow".to_string())?;
    if out.len() != expected {
        return Err(format!(
            "mismatched frame length: expected {expected} bytes, got {}",
            out.len()
        ));
    }
    #[cfg(target_endian = "little")]
    {
        // SAFETY: [u16; 4] has no padding and on little-endian targets its
        // bytes already match four RGBA16F LE samples. u8 has alignment 1.
        let raw = unsafe { std::slice::from_raw_parts(pixels.as_ptr().cast::<u8>(), expected) };
        out.copy_from_slice(raw);
    }
    #[cfg(not(target_endian = "little"))]
    {
        write_pixel_bytes_portable(pixels, out)?;
    }
    Ok(())
}

#[cfg(any(not(target_endian = "little"), test))]
fn write_pixel_bytes_portable(pixels: &[[u16; 4]], out: &mut [u8]) -> Result<(), String> {
    let expected = pixels
        .len()
        .checked_mul(8)
        .ok_or_else(|| "pixel byte count overflow".to_string())?;
    if out.len() != expected {
        return Err(format!(
            "mismatched frame length: expected {expected} bytes, got {}",
            out.len()
        ));
    }
    for (pixel, slot) in pixels.iter().zip(out.chunks_exact_mut(8)) {
        for (value, bytes) in pixel.iter().zip(slot.chunks_exact_mut(2)) {
            bytes.copy_from_slice(&value.to_le_bytes());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use exr::prelude::f16;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier};

    fn fixture_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/exr")
    }

    fn fixture(name: &str) -> PathBuf {
        fixture_dir().join(name)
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

    fn decode_hex(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0);
        (0..hex.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
            .collect()
    }

    const EXPECTED_CASES: &[(&str, u32, &str)] = &[
        (
            "tiny_4x2.exr",
            2048,
            "040000000200000004000000003c00400042003c004000400044003c004200400045003c004400400046003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c",
        ),
        (
            "tiny_4x2.exr",
            4096,
            "040000000200000004000000003c00400042003c004000400044003c004200400045003c004400400046003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c",
        ),
        (
            "tiny_4x2.exr",
            4,
            "040000000200000004000000003c00400042003c004000400044003c004200400045003c004400400046003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c",
        ),
        (
            "tiny_4x2.exr",
            2,
            "020000000100000004000000003e003e0042003c0043003e0045003c",
        ),
        (
            "tiny_4x2.exr",
            1,
            "0100000001000000040000000041003e0044003c",
        ),
        (
            "odd_5x3_rgb_f16.exr",
            2048,
            "050000000300000004000000003c00420042003c004000420044003c004200420045003c004400420046003c004500420047003c003c00400040003c004000400042003c004200400044003c004400400045003c004500400046003c003c003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c0045003c",
        ),
        (
            "odd_5x3_rgb_f16.exr",
            4096,
            "050000000300000004000000003c00420042003c004000420044003c004200420045003c004400420046003c004500420047003c003c00400040003c004000400042003c004200400044003c004400400045003c004500400046003c003c003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c0045003c",
        ),
        (
            "odd_5x3_rgb_f16.exr",
            4,
            "040000000200000004000000003c00420042003c004000420044003c004200420045003c804400428046003c003c003e003e003c0040003e0041003c0042003e0043003c8044003e0045003c",
        ),
        (
            "odd_5x3_rgb_f16.exr",
            2,
            "020000000100000004000000003e00400041003c004400400045003c",
        ),
        (
            "odd_5x3_rgb_f16.exr",
            1,
            "010000000100000004000000004200400044003c",
        ),
        (
            "rgba_4x2_f16.exr",
            2048,
            "040000000200000004000000003c004000409a35004000400040333700420040004066380044004000403339003c003c004000340040003c00409a350042003c004033370044003c00406638",
        ),
        (
            "rgba_4x2_f16.exr",
            4096,
            "040000000200000004000000003c004000409a35004000400040333700420040004066380044004000403339003c003c004000340040003c00409a350042003c004033370044003c00406638",
        ),
        (
            "rgba_4x2_f16.exr",
            4,
            "040000000200000004000000003c004000409a35004000400040333700420040004066380044004000403339003c003c004000340040003c00409a350042003c004033370044003c00406638",
        ),
        (
            "rgba_4x2_f16.exr",
            2,
            "020000000100000004000000003e003e00409a350043003e00406638",
        ),
        (
            "rgba_4x2_f16.exr",
            1,
            "0100000001000000040000000041003e00403337",
        ),
        (
            "rgb_4x2_f32.exr",
            2048,
            "04000000020000000400000000380038003e003c003c0038003e003c003e0038003e003c00400038003e003c00380034003e003c003c0034003e003c003e0034003e003c00400034003e003c",
        ),
        (
            "rgb_4x2_f32.exr",
            4096,
            "04000000020000000400000000380038003e003c003c0038003e003c003e0038003e003c00400038003e003c00380034003e003c003c0034003e003c003e0034003e003c00400034003e003c",
        ),
        (
            "rgb_4x2_f32.exr",
            4,
            "04000000020000000400000000380038003e003c003c0038003e003c003e0038003e003c00400038003e003c00380034003e003c003c0034003e003c003e0034003e003c00400034003e003c",
        ),
        (
            "rgb_4x2_f32.exr",
            2,
            "020000000100000004000000003a0036003e003c003f0036003e003c",
        ),
        (
            "rgb_4x2_f32.exr",
            1,
            "010000000100000004000000003d0036003e003c",
        ),
        (
            "rgb_4x2_u32.exr",
            2048,
            "040000000200000004000000003c00400042003c004000400044003c004200400045003c004400400046003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c",
        ),
        (
            "rgb_4x2_u32.exr",
            4096,
            "040000000200000004000000003c00400042003c004000400044003c004200400045003c004400400046003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c",
        ),
        (
            "rgb_4x2_u32.exr",
            4,
            "040000000200000004000000003c00400042003c004000400044003c004200400045003c004400400046003c003c003c0040003c0040003c0042003c0042003c0044003c0044003c0045003c",
        ),
        (
            "rgb_4x2_u32.exr",
            2,
            "020000000100000004000000003e003e0042003c0043003e0045003c",
        ),
        (
            "rgb_4x2_u32.exr",
            1,
            "0100000001000000040000000041003e0044003c",
        ),
        (
            "one_3x1_rgb_f16.exr",
            2048,
            "030000000100000004000000003c00400042003c004000400042003c004200400042003c",
        ),
        (
            "one_3x1_rgb_f16.exr",
            4096,
            "030000000100000004000000003c00400042003c004000400042003c004200400042003c",
        ),
        (
            "one_3x1_rgb_f16.exr",
            4,
            "030000000100000004000000003c00400042003c004000400042003c004200400042003c",
        ),
        (
            "one_3x1_rgb_f16.exr",
            2,
            "020000000100000004000000003c00400042003c004100400042003c",
        ),
        (
            "one_3x1_rgb_f16.exr",
            1,
            "010000000100000004000000004000400042003c",
        ),
    ];

    #[test]
    fn decodes_fixture_frame_with_rgba16f_header_and_alpha() {
        let bytes = decode_exr_frame(&fixture("tiny_4x2.exr"), u32::MAX).expect("decode fixture");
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
        let bytes = decode_exr_frame(&fixture("tiny_4x2.exr"), 4).expect("decode fixture");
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
    fn axis_ranges_partition_the_source_into_compact_pairs() {
        assert_eq!(axis_ranges(3, 1), vec![[0, 3]]);
        assert_eq!(axis_ranges(4, 4), vec![[0, 1], [1, 2], [2, 3], [3, 4]]);
        assert_eq!(axis_ranges(5, 3), vec![[0, 1], [1, 3], [3, 5]]);
        let wide = axis_ranges(7500, 2048);
        assert_eq!(wide.len(), 2048);
        assert_eq!(wide[0][0], 0);
        assert_eq!(wide[2047][1], 7500);
        for pair in wide.windows(2) {
            assert_eq!(pair[0][1], pair[1][0]);
            assert!(pair[0][0] < pair[0][1]);
        }
    }

    #[test]
    fn zero_max_size_is_rejected() {
        assert!(target_size(4, 2, 0).is_err());
        let error = decode_exr_frame(&fixture("tiny_4x2.exr"), 0).unwrap_err();
        assert!(error.contains("max_size"), "unexpected error: {error}");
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
    fn write_pixel_bytes_rejects_mismatched_output_length() {
        let pixels = [[0u16; 4]];
        let mut short = [0u8; 7];
        assert!(write_pixel_bytes(&pixels, &mut short).is_err());
        let mut expected = [0u8; 8];
        write_pixel_bytes(&pixels, &mut expected).unwrap();
        assert_eq!(expected, [0u8; 8]);

        let mixed = [[0x1234_u16, 0x5678, 0x9abc, 0xdef0]];
        let mut bytes = [0u8; 8];
        write_pixel_bytes_portable(&mixed, &mut bytes).unwrap();
        assert_eq!(bytes, [0x34, 0x12, 0x78, 0x56, 0xbc, 0x9a, 0xf0, 0xde]);
    }

    #[test]
    #[cfg(target_endian = "little")]
    fn frame_pixel_words_uses_aligned_pixel_bytes_only() {
        let mut buf = vec![0_u8; 64];
        let base = buf.as_ptr() as usize;
        let aligned_offset = (4 - (base + 12) % 4) % 4;
        let frame = &mut buf[aligned_offset..aligned_offset + 20];
        let words = frame_pixel_words(frame).expect("4-byte aligned pixels");
        assert_eq!(words.len(), 2);
        words[0] = 0x5678_1234;
        words[1] = 0xdef0_9abc;
        assert_eq!(
            &frame[12..],
            &[0x34, 0x12, 0x78, 0x56, 0xbc, 0x9a, 0xf0, 0xde]
        );

        let misaligned_offset = (aligned_offset + 1) % 4;
        let frame = &mut buf[misaligned_offset..misaligned_offset + 20];
        assert!(frame_pixel_words(frame).is_none());

        let mut short = [0_u8; 8];
        assert!(frame_pixel_words(&mut short).is_none());
    }

    #[test]
    fn packed_byte_encoders_match_little_endian_layout() {
        let packed = [0x5678_1234_u32, 0xdef0_9abc];
        let mut bytes = [0u8; 8];
        write_packed_bytes(&packed, &mut bytes).unwrap();
        assert_eq!(bytes, [0x34, 0x12, 0x78, 0x56, 0xbc, 0x9a, 0xf0, 0xde]);

        let mut portable = [0u8; 8];
        write_packed_bytes_portable(&packed, &mut portable).unwrap();
        assert_eq!(portable, bytes);

        let mut short = [0u8; 7];
        assert!(write_packed_bytes(&packed, &mut short).is_err());
        assert!(write_packed_bytes_portable(&packed, &mut short).is_err());
    }

    #[test]
    fn fixture_and_edge_decodes_match_expected_bytes_at_all_caps() {
        for &(name, max_size, expected_hex) in EXPECTED_CASES {
            let bytes = decode_exr_frame(&fixture(name), max_size)
                .unwrap_or_else(|error| panic!("{name} at {max_size}: {error}"));
            assert_eq!(
                bytes,
                decode_hex(expected_hex),
                "{name} at max_size {max_size}"
            );
        }
    }

    #[test]
    fn decode_exr_frame_shrinks_fixture() {
        let bytes = decode_exr_frame(&fixture("tiny_4x2.exr"), 2).expect("shrunk decode");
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
    fn cap_rejects_oversized_dimensions() {
        let error = capped_pixel_count(10_000, 10_000).unwrap_err();
        assert!(error.contains("10000"), "unexpected error: {error}");
        assert!(error.contains("64"), "unexpected error: {error}");
        assert_eq!(capped_pixel_count(4, 2), Ok(8));
    }

    #[test]
    fn precheck_gate_runs_before_allocation() {
        let hostile = std::env::temp_dir().join(format!(
            "usdbee_exr_decode_hostile_{}.exr",
            std::process::id()
        ));
        let mut bytes = fs::read(fixture("tiny_4x2.exr")).expect("read fixture");
        for prefix in [
            b"dataWindow\x00box2i\x00\x10\x00\x00\x00".as_slice(),
            b"displayWindow\x00box2i\x00\x10\x00\x00\x00".as_slice(),
        ] {
            let index = bytes
                .windows(prefix.len())
                .position(|window| window == prefix)
                .expect("window attribute");
            let payload = index + prefix.len();
            bytes[payload + 8..payload + 12].copy_from_slice(&9999_i32.to_le_bytes());
            bytes[payload + 12..payload + 16].copy_from_slice(&9999_i32.to_le_bytes());
        }
        fs::write(&hostile, &bytes).expect("write hostile fixture");
        let meta = exr::meta::MetaData::read_from_file(&hostile, false).expect("meta read");
        assert_eq!(meta.headers[0].layer_size.width(), 10_000);
        assert_eq!(meta.headers[0].layer_size.height(), 10_000);

        let planar = decode_planar_strict(&hostile).err().expect("cap error");
        assert!(planar.contains("64"), "unexpected error: {planar}");
        let rgba = decode_rgba16f(&hostile).unwrap_err();
        assert!(rgba.contains("64"), "unexpected error: {rgba}");
        let frame = decode_exr_frame(&hostile, 2048).unwrap_err();
        assert!(frame.contains("64"), "unexpected error: {frame}");
        let _ = fs::remove_file(&hostile);

        decode_exr_frame(&fixture("tiny_4x2.exr"), 2048).expect("tiny fixture decodes");
    }

    #[test]
    fn precheck_rejects_oversized_later_part() {
        let meta = exr::meta::MetaData::read_from_file(fixture("tiny_4x2.exr"), false)
            .expect("read tiny meta");
        let mut oversized = meta.headers[0].clone();
        oversized.layer_size = exr::math::Vec2(10_000, 10_000);

        let mut bytes = Vec::new();
        bytes.extend_from_slice(&[0x76, 0x2f, 0x31, 0x01]);
        bytes.extend_from_slice(&(2_u32 | (1 << 12)).to_le_bytes());
        meta.headers[0]
            .write(&mut bytes)
            .expect("write small part header");
        oversized
            .write(&mut bytes)
            .expect("write oversized part header");
        bytes.push(0); // sequence end of the multi-part header list

        let path = std::env::temp_dir().join(format!(
            "usdbee_exr_decode_multipart_{}.exr",
            std::process::id()
        ));
        fs::write(&path, &bytes).expect("write multipart fixture");
        let parsed =
            exr::meta::MetaData::read_from_file(&path, false).expect("read multipart meta");
        assert_eq!(parsed.headers.len(), 2);
        assert_eq!(parsed.headers[0].layer_size.width(), 4);
        assert_eq!(parsed.headers[1].layer_size.width(), 10_000);

        let error = precheck_exr_dimensions(&path).unwrap_err();
        let _ = fs::remove_file(&path);
        assert!(error.contains("10000"), "unexpected error: {error}");
        assert!(error.contains("64"), "unexpected error: {error}");
    }

    #[test]
    fn missing_path_returns_err() {
        let missing = fixture_dir().join("does-not-exist.exr");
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

    #[test]
    fn from_f32_const_matches_from_f32_on_special_values() {
        let values = [
            0.0_f32,
            -0.0,
            1.0,
            -1.0,
            f32::MIN_POSITIVE,
            -f32::MIN_POSITIVE,
            f32::from_bits(1),
            f32::from_bits(u32::MAX),
            2.0_f32.powi(-14),
            2.0_f32.powi(-15),
            2.0_f32.powi(-24),
            3.0 * 2.0_f32.powi(-25),
            2.0_f32.powi(-25),
            65504.0,
            65519.999,
            65520.0,
            65536.0,
            1.0 + 2.0_f32.powi(-11),
            1.0 + 3.0 * 2.0_f32.powi(-11),
            f32::INFINITY,
            f32::NEG_INFINITY,
            f32::NAN,
            f32::from_bits(0x7FC0_0001),
            f32::from_bits(0x7FFF_FFFF),
            f32::from_bits(0xFFC0_1234),
        ];
        for value in values {
            assert_eq!(
                f16::from_f32_const(value).to_bits(),
                f16::from_f32(value).to_bits(),
                "value bits {:#010x}",
                value.to_bits()
            );
        }
        for bits in 0..=u16::MAX {
            let f32_value = f16::from_bits(bits).to_f32();
            assert_eq!(
                f16::from_f32_const(f32_value).to_bits(),
                f16::from_f32(f32_value).to_bits(),
                "half bits {bits:#06x}"
            );
        }
    }

    #[test]
    fn two_threads_decode_fixture_concurrently() {
        let expected = decode_exr_frame(&fixture("tiny_4x2.exr"), 2048).expect("decode fixture");
        let barrier = Arc::new(Barrier::new(2));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let barrier = Arc::clone(&barrier);
                let path = fixture("tiny_4x2.exr");
                std::thread::spawn(move || {
                    barrier.wait();
                    decode_exr_frame(&path, 2048)
                })
            })
            .collect();
        for handle in handles {
            let bytes = handle.join().expect("thread join").expect("decode fixture");
            assert_eq!(bytes, expected);
        }
    }
}
