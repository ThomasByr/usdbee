use std::path::Path;

const ALLOWED_MAX_SIZES: [u32; 2] = [2048, 4096];

/// Decodes an EXR material texture into a binary RGBA16F frame, with an
/// explicit cap so the webview never receives an oversized texture.
pub fn decode_exr_bytes(path: &str, max_size: u32) -> Result<Vec<u8>, String> {
    if !ALLOWED_MAX_SIZES.contains(&max_size) {
        return Err(format!(
            "unsupported max_size {max_size}; expected 2048 or 4096"
        ));
    }
    crate::exr_decode::decode_exr_frame(Path::new(path), max_size)
}

#[tauri::command]
pub async fn get_exr_texture(path: String, max_size: u32) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || decode_exr_bytes(&path, max_size))
        .await
        .map_err(|error| format!("EXR decode task failed: {error}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fixture() -> String {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/exr/tiny_4x2.exr")
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn decodes_fixture_at_2048_cap() {
        let bytes = decode_exr_bytes(&fixture(), 2048).expect("decode fixture");
        assert_eq!(bytes.len(), 12 + 4 * 2 * 8);
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 4);
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 4);
    }

    #[test]
    fn accepts_4096_cap() {
        let bytes = decode_exr_bytes(&fixture(), 4096).expect("decode fixture");
        assert_eq!(bytes.len(), 76);
    }

    #[test]
    fn rejects_max_size_outside_allowed_values() {
        let fixture = fixture();
        for bad in [0_u32, 1024, 8192] {
            let error = decode_exr_bytes(&fixture, bad).unwrap_err();
            assert!(
                error.contains("unsupported") && error.contains(&bad.to_string()),
                "unexpected error for {bad}: {error}"
            );
        }
    }

    #[test]
    fn missing_fixture_returns_err() {
        let missing: PathBuf = Path::new(env!("CARGO_MANIFEST_DIR")).join("no-such-file.exr");
        let error = decode_exr_bytes(&missing.to_string_lossy(), 2048).unwrap_err();
        assert!(!error.is_empty());
    }
}
