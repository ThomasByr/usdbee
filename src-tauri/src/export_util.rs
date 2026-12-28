use std::path::Path;

pub const EXPORT_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "mp4"];
const VIDEO_EXPORT_EXTENSIONS: &[&str] = &["mp4"];
const MAX_EXPORT_BYTES: u64 = 4 * 1024 * 1024 * 1024;

pub(crate) fn validate_export(path: &str, bytes: &[u8]) -> Result<(), String> {
    validate_export_exts(path, bytes, EXPORT_EXTENSIONS)
}

pub(crate) fn validate_video_export(path: &str, bytes: &[u8]) -> Result<(), String> {
    validate_export_exts(path, bytes, VIDEO_EXPORT_EXTENSIONS)
}

fn validate_export_exts(path: &str, bytes: &[u8], allowed: &[&str]) -> Result<(), String> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !allowed.contains(&ext.as_str()) {
        return Err(format!(
            "Unsupported export format '{}'. Allowed formats: {}.",
            ext,
            allowed.join(", ")
        ));
    }
    if bytes.is_empty() {
        return Err("Cannot export an empty file.".into());
    }
    if bytes.len() as u64 > MAX_EXPORT_BYTES {
        return Err("Export exceeds the maximum size of 4 GiB.".into());
    }
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_rejects_unlisted_extension() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("payload.sh");

        let result = validate_export(path.to_string_lossy().as_ref(), b"evil".as_slice());

        assert!(result.is_err(), ".sh export must be rejected");
        assert!(
            result.unwrap_err().contains("png"),
            "error must list allowed extension"
        );
    }

    #[test]
    fn export_rejects_extensionless_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("payload");

        let result = validate_export(path.to_string_lossy().as_ref(), b"data".as_slice());

        assert!(result.is_err(), "extensionless export must be rejected");
    }

    #[test]
    fn export_rejects_empty_payload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("payload.png");

        let result = validate_export(path.to_string_lossy().as_ref(), b"".as_slice());

        assert!(result.is_err(), "empty payload must be rejected");
    }

    #[test]
    fn export_accepts_whitelisted_extension() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("payload.png");

        let result = validate_export(path.to_string_lossy().as_ref(), b"png data".as_slice());

        assert!(result.is_ok(), "whitelisted export must pass validation");
    }

    #[test]
    fn percent_encoded_path_round_trips() {
        let encoded = "%2Ftmp%2FMy%20Videos%2FCaf%C3%A9%20%E6%BC%A2%E5%AD%97.mp4";
        assert_eq!(percent_decode(encoded), "/tmp/My Videos/Café 漢字.mp4");
    }

    #[test]
    fn video_export_rejects_non_mp4_extensions() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["payload.png", "payload.jpg", "payload"] {
            let path = dir.path().join(name);
            let result =
                validate_video_export(path.to_string_lossy().as_ref(), b"mp4 data".as_slice());
            assert!(result.is_err(), "{name} must be rejected for video export");
            let error = result.unwrap_err();
            assert!(error.contains("mp4"), "error must list mp4: {error}");
            assert!(
                error.contains("Unsupported export format"),
                "error names the format: {error}"
            );
        }
    }

    #[test]
    fn video_export_accepts_mp4_and_rejects_empty() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["payload.mp4", "payload.MP4"] {
            let path = dir.path().join(name);
            assert!(
                validate_video_export(path.to_string_lossy().as_ref(), b"mp4 data".as_slice())
                    .is_ok(),
                "{name} must pass video validation"
            );
        }
        let path = dir.path().join("payload.mp4");
        let error = validate_video_export(path.to_string_lossy().as_ref(), b"".as_slice())
            .expect_err("empty video payload must be rejected");
        assert_eq!(error, "Cannot export an empty file.");
    }
}
