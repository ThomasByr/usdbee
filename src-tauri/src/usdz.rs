use std::fs;
use std::path::Path;

pub(crate) fn sanitize_entry_name(entry: &str, out_dir: &Path) -> Option<std::path::PathBuf> {
    // Zip entry names may use windows-style separators; normalize first so
    // drive letters and UNC prefixes are caught on every platform.
    let normalized = entry.replace('\\', "/");
    if normalized.is_empty() {
        return None;
    }
    let path = Path::new(&normalized);
    if path.is_absolute() {
        return None;
    }
    for component in path.components() {
        match component {
            std::path::Component::Normal(c) => {
                // Windows drive letter like "C:" or drive-relative "C:evil.txt"
                let bytes = c.as_encoded_bytes();
                if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
                    return None;
                }
            }
            std::path::Component::CurDir => {}
            _ => return None, // ParentDir, RootDir, Prefix
        }
    }
    let mut out_path = out_dir.to_path_buf();
    for component in path.components() {
        if let std::path::Component::Normal(c) = component {
            out_path.push(c);
        }
    }
    Some(out_path)
}

const MAX_EXTRACTED_BYTES: u64 = 8 * 1024 * 1024 * 1024;

fn extraction_cap_message(cap: u64) -> String {
    format!("Archive exceeds extraction cap of {} bytes", cap)
}

pub(crate) fn extract_archive<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    out_dir: &Path,
) -> Result<String, String> {
    extract_archive_inner(archive, out_dir, MAX_EXTRACTED_BYTES)
}

fn extract_archive_inner<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    out_dir: &Path,
    cap: u64,
) -> Result<String, String> {
    let result = extract_into(archive, out_dir, cap);
    if result.is_err() {
        // Rejected or corrupt archives must not leave partially extracted
        // content behind; cleanup is best-effort and the original error wins.
        let _ = fs::remove_dir_all(out_dir);
    }
    result
}

fn extract_into<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    out_dir: &Path,
    cap: u64,
) -> Result<String, String> {
    fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let mut root_file: Option<String> = None;
    let mut first_file: Option<String> = None;
    let mut total_bytes: u64 = 0;

    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read archive entry {}: {}", i, e))?;
        let name = file
            .name()
            .map_err(|e| format!("Failed to read archive entry {}: {}", i, e))?
            .to_string();
        let outpath = sanitize_entry_name(&name, out_dir)
            .ok_or_else(|| format!("Refusing unsafe archive entry: {}", name))?;

        if file.is_dir() {
            fs::create_dir_all(&outpath).map_err(|e| e.to_string())?;
            continue;
        }
        total_bytes = total_bytes.checked_add(file.size()).ok_or_else(|| {
            format!(
                "{} (entry sizes overflow the 64-bit extraction limit)",
                extraction_cap_message(cap)
            )
        })?;
        if total_bytes > cap {
            return Err(extraction_cap_message(cap));
        }
        if let Some(parent) = outpath.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut outfile = fs::File::create(&outpath).map_err(|e| e.to_string())?;
        std::io::copy(&mut file, &mut outfile).map_err(|e| e.to_string())?;

        let abs_str = outpath
            .to_string_lossy()
            .replace("\\\\?\\", "")
            .replace("//?/", "");
        if first_file.is_none() {
            first_file = Some(abs_str.clone());
        }
        if root_file.is_none()
            && (name.ends_with(".usdc") || name.ends_with(".usda") || name.ends_with(".usd"))
        {
            root_file = Some(abs_str);
        }
    }

    root_file
        .or(first_file)
        .ok_or_else(|| "Empty USDZ archive".into())
}

/// Expands a leading `~` (`~`, `~/...`, or `~\...`) against `home`; anything
/// else is returned verbatim. Takes the home so tests stay deterministic.
pub(crate) fn expand_home_with(input: &str, home: &Path) -> std::path::PathBuf {
    if input == "~" {
        return home.to_path_buf();
    }
    match input
        .strip_prefix("~/")
        .or_else(|| input.strip_prefix("~\\"))
    {
        Some(rest) => home.join(rest),
        None => std::path::PathBuf::from(input),
    }
}

/// Filesystem-side `~` expansion. No home to expand against means the input
/// is used as given.
pub(crate) fn expand_home(input: &str) -> std::path::PathBuf {
    match std::env::home_dir() {
        Some(home) => expand_home_with(input, &home),
        None => std::path::PathBuf::from(input),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in entries {
            w.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    #[test]
    fn rejects_parent_traversal() {
        let out = Path::new("/tmp/out");
        assert_eq!(sanitize_entry_name("../../evil.txt", out), None);
    }

    #[test]
    fn rejects_absolute_path() {
        let out = Path::new("/tmp/out");
        assert_eq!(sanitize_entry_name("/etc/evil", out), None);
    }

    #[test]
    fn rejects_windows_drive_letter() {
        let out = Path::new("/tmp/out");
        assert_eq!(sanitize_entry_name("C:\\evil.txt", out), None);
    }

    #[test]
    fn accepts_nested_relative_entry() {
        let out = Path::new("/tmp/out");
        assert_eq!(
            sanitize_entry_name("assets/model.usdc", out),
            Some(out.join("assets/model.usdc"))
        );
    }

    #[test]
    fn accepts_dot_prefixed_entry() {
        let out = Path::new("/tmp/out");
        assert_eq!(
            sanitize_entry_name("./ok.usda", out),
            Some(out.join("ok.usda"))
        );
    }

    #[test]
    fn traversal_entry_aborts_extraction() {
        let bytes = make_zip(&[
            ("../traversal.txt", b"pwn"),
            ("assets/model.usda", b"usd data"),
        ]);
        let tmp = tempfile::tempdir().unwrap();
        let outside_dir = tmp.path().parent().unwrap();
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();

        let result = extract_archive(&mut archive, tmp.path());

        assert!(result.is_err(), "traversal entry must abort extraction");
        assert!(!tmp.path().join("traversal.txt").exists());
        assert!(!outside_dir.join("traversal.txt").exists());
    }

    #[test]
    fn valid_archive_extracts_and_picks_root_file() {
        let bytes = make_zip(&[
            ("assets/model.usda", b"usd data"),
            ("assets/texture.png", b"png data"),
        ]);
        let tmp = tempfile::tempdir().unwrap();
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();

        let root = extract_archive(&mut archive, tmp.path()).unwrap();

        assert_eq!(
            Path::new(&root),
            tmp.path().join("assets").join("model.usda")
        );
        assert!(tmp.path().join("assets/model.usda").exists());
        assert!(tmp.path().join("assets/texture.png").exists());
    }

    #[test]
    fn rejected_archive_after_valid_entry_leaves_no_output_dir() {
        let bytes = make_zip(&[
            ("assets/model.usda", b"usd data"),
            ("../traversal.txt", b"pwn"),
        ]);
        let tmp = tempfile::tempdir().unwrap();
        let out_dir = tmp.path().join("extracted");
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();

        let result = extract_archive(&mut archive, &out_dir);

        assert!(result.is_err(), "traversal entry must abort extraction");
        assert!(
            !out_dir.exists(),
            "a rejected archive must not leave partially extracted content"
        );
    }

    #[test]
    fn extraction_cap_refuses_when_total_exceeds_cap() {
        let kb = vec![b'a'; 1024];
        let bytes = make_zip(&[("assets/a.bin", &kb), ("assets/b.bin", &kb)]);
        let tmp = tempfile::tempdir().unwrap();
        let out_dir = tmp.path().join("extracted");
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();

        let result = extract_archive_inner(&mut archive, &out_dir, 1024);

        let err = result.unwrap_err();
        assert!(err.contains("1024"), "error must mention the cap: {err}");
        assert!(!out_dir.exists(), "capped extraction must remove out_dir");
    }

    #[test]
    fn extraction_cap_allows_archive_at_cap() {
        let kb = vec![b'a'; 1024];
        let bytes = make_zip(&[("assets/a.bin", &kb)]);
        let tmp = tempfile::tempdir().unwrap();
        let out_dir = tmp.path().join("extracted");
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();

        let root = extract_archive_inner(&mut archive, &out_dir, 1024).unwrap();

        assert_eq!(Path::new(&root), out_dir.join("assets").join("a.bin"));
    }

    #[test]
    fn expand_home_resolves_bare_tilde_and_tilde_paths() {
        let home = Path::new("/home/beekeeper");

        assert_eq!(expand_home_with("~", home), home);
        assert_eq!(
            expand_home_with("~/Code/bike.usd", home),
            home.join("Code/bike.usd")
        );
    }

    #[test]
    fn expand_home_leaves_other_paths_alone() {
        let home = Path::new("/home/beekeeper");

        assert_eq!(expand_home_with("~foo", home), Path::new("~foo"));
        assert_eq!(
            expand_home_with("rel/bike.usd", home),
            Path::new("rel/bike.usd")
        );
        assert_eq!(
            expand_home_with("/abs/bike.usd", home),
            Path::new("/abs/bike.usd")
        );
    }

    #[test]
    fn expand_home_resolves_backslash_tilde_paths() {
        let home = Path::new("/home/beekeeper");

        assert_eq!(expand_home_with("~\\docs", home), home.join("docs"));
    }
}
