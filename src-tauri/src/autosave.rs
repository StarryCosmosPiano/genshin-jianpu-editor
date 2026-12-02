use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const DAY_MS: u64 = 86_400_000;
static LOCK: Mutex<()> = Mutex::new(());
static NEXT_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRecord {
    id: String,
    file_name: String,
    created_at: u64,
    hash: String,
}

#[derive(Deserialize, Serialize)]
struct Manifest {
    version: u32,
    project_path: String,
    records: Vec<BackupRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    latest_id: Option<String>,
    #[serde(default)]
    retired: Vec<BackupRecord>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupWriteResult {
    records: Vec<BackupRecord>,
    warning: Option<String>,
}

fn message(error: impl std::fmt::Display) -> String { error.to_string() }

fn is_reparse(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() { return true; }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return metadata.file_attributes() & 0x400 != 0;
    }
    #[cfg(not(windows))]
    false
}

/// Check every ancestor without following symlinks or Windows junctions.
fn check_path(path: &Path, allow_missing_leaf: bool) -> Result<(), String> {
    let mut current = PathBuf::new();
    let components: Vec<_> = path.components().collect();
    for (index, component) in components.iter().enumerate() {
        if matches!(component, Component::ParentDir) { return Err("自动保存路径不能包含上级目录".into()); }
        current.push(component.as_os_str());
        // A Windows drive prefix is not itself a directory until the root is appended.
        if matches!(component, Component::Prefix(_)) { continue; }
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if is_reparse(&metadata) { return Err("自动保存不支持符号链接、目录联接或重解析点".into()); }
                if index + 1 < components.len() && !metadata.is_dir() { return Err("自动保存路径的父级不是文件夹".into()); }
            }
            Err(error) if allow_missing_leaf && index + 1 == components.len()
                && error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => return Err(message(error)),
        }
    }
    Ok(())
}

fn project_directory(project_path: &str, create: bool) -> Result<(PathBuf, PathBuf), String> {
    let source = Path::new(project_path);
    if !source.is_absolute() { return Err("自动保存需要已经保存的绝对文件路径".into()); }
    check_path(source, true)?;
    if let Ok(metadata) = fs::symlink_metadata(source) {
        if !metadata.is_file() { return Err("项目不是普通文件".into()); }
    }
    let extension = source.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    if extension != "txt" && extension != "jpwabc" { return Err("只支持 TXT 或 JPW 项目的恢复副本".into()); }
    let parent = source.parent().ok_or("项目没有父文件夹")?;
    let canonical_parent = fs::canonicalize(parent).map_err(message)?;
    check_path(&canonical_parent, false)?;
    let name = source.file_name().ok_or("项目没有文件名")?;
    let project = canonical_parent.join(name);
    let directory = canonical_parent.join(format!("{}.autosave", name.to_string_lossy()));
    check_path(&directory, true)?;
    if create && !directory.try_exists().map_err(message)? {
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(message(error)),
        }
        // Another editor may have created the same project's directory.
        check_path(&directory, false)?;
    }
    if directory.try_exists().map_err(message)? && !fs::symlink_metadata(&directory).map_err(message)?.is_dir() {
        return Err("自动保存目标不是文件夹".into());
    }
    Ok((project, directory))
}

// This file keeps its identity while manifest.json is replaced. The OS releases
// its lock when a process exits, including after a failed write or an editor crash.
fn lock_history(directory: &Path, writing: bool) -> Result<Option<File>, String> {
    let path = directory.join(".history.lock");
    check_path(&path, true)?;
    match fs::symlink_metadata(&path) {
        Ok(metadata) if !metadata.is_file() => return Err("恢复历史锁不是普通文件".into()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !writing { return Ok(None); } // Read an older, possibly read-only backup directory.
        }
        Err(error) => return Err(message(error)),
    }
    let file = OpenOptions::new().read(true).write(writing).create(writing).open(path).map_err(message)?;
    if writing { file.lock() } else { file.lock_shared() }.map_err(message)?;
    Ok(Some(file))
}

fn record_path(directory: &Path, record: &BackupRecord, missing: bool) -> Result<PathBuf, String> {
    let safe_id = !record.id.is_empty() && record.id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-');
    let file = Path::new(&record.file_name);
    if !safe_id || file.components().count() != 1 || !matches!(file.components().next(), Some(Component::Normal(_)))
        || !record.file_name.starts_with(&format!("backup-{}-{}.", record.created_at, record.id))
        || !matches!(file.extension().and_then(|value| value.to_str()), Some("txt" | "jpwabc")) {
        return Err("恢复历史清单包含不安全的文件名".into());
    }
    let path = directory.join(file);
    check_path(&path, missing)?;
    if path.try_exists().map_err(message)? && !fs::symlink_metadata(&path).map_err(message)?.is_file() { return Err("恢复副本不是普通文件".into()); }
    Ok(path)
}

fn load_manifest(project: &Path, directory: &Path) -> Result<Manifest, String> {
    let file = directory.join("manifest.json");
    check_path(&file, true)?;
    if !file.try_exists().map_err(message)? {
        return Ok(Manifest { version: 1, project_path: project.to_string_lossy().into_owned(),
            records: vec![], latest_id: None, retired: vec![] });
    }
    let metadata = fs::symlink_metadata(&file).map_err(message)?;
    if !metadata.is_file() || metadata.len() > 10_485_760 { return Err("恢复历史清单不是有效文件".into()); }
    let mut manifest: Manifest = serde_json::from_slice(&fs::read(&file).map_err(message)?).map_err(message)?;
    if manifest.version != 1 || Path::new(&manifest.project_path) != project { return Err("恢复历史属于其他项目".into()); }
    let mut identities = std::collections::HashSet::new();
    let mut missing = std::collections::HashSet::new();
    for record in manifest.records.iter().chain(manifest.retired.iter()) {
        let path = record_path(directory, record, true)?;
        if !path.try_exists().map_err(message)? { missing.insert(record.id.clone()); }
        if !identities.insert(&record.id) { return Err("恢复历史清单含重复版本".into()); }
    }
    // A moved/deleted copy cannot serve as the oldest recovery point during retention.
    manifest.records.retain(|record| !missing.contains(&record.id));
    // Snapshot timestamps can arrive out of order. Older manifests had no commit ID and could
    // still have the newest record appended at the end after an interrupted retention pass.
    let latest_id = manifest.latest_id.as_ref();
    manifest.records.sort_by_key(|record| (Some(&record.id) != latest_id, std::cmp::Reverse(record.created_at)));
    Ok(manifest)
}

fn unique_id() -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("{:x}-{:x}-{:x}", nanos, std::process::id(), NEXT_ID.fetch_add(1, Ordering::Relaxed))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("没有目标文件夹")?;
    check_path(parent, false)?;
    check_path(path, true)?;
    let temporary = parent.join(format!(".pending-{}.tmp", unique_id()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&temporary).map_err(message)?;
    let operation = (|| {
        file.write_all(bytes).map_err(message)?;
        file.sync_all().map_err(message)?;
        drop(file);
        check_path(parent, false)?;
        check_path(path, true)?;
        fs::rename(&temporary, path).map_err(message)
    })();
    if operation.is_err() && check_path(&temporary, false).is_ok() { let _ = fs::remove_file(&temporary); }
    operation
}

fn store_manifest(directory: &Path, manifest: &Manifest) -> Result<(), String> {
    atomic_write(&directory.join("manifest.json"), &serde_json::to_vec_pretty(manifest).map_err(message)?)
}

fn retain(records: &[BackupRecord], now: u64, interval_ms: u64, maximum: usize) -> Vec<BackupRecord> {
    let newest_id = records.first().map(|record| record.id.as_str());
    let mut kept: Vec<_> = records.iter().filter(|record| now.saturating_sub(record.created_at) <= DAY_MS).cloned().collect();
    kept.sort_by(|left, right| now.saturating_sub(left.created_at).cmp(&now.saturating_sub(right.created_at))
        .then_with(|| (Some(right.id.as_str()) == newest_id).cmp(&(Some(left.id.as_str()) == newest_id)))
        .then_with(|| right.created_at.cmp(&left.created_at)));
    if maximum == 1 { kept.truncate(1); return kept; }
    while kept.len() > maximum {
        let positions: Vec<_> = kept.iter().map(|record| (now.saturating_sub(record.created_at) as f64 / interval_ms as f64).ln_1p()).collect();
        let mut minimum = f64::INFINITY;
        let mut selected = 1;
        for index in 1..kept.len() - 1 {
            let cost = (positions[index] - positions[index - 1]) * (positions[index + 1] - positions[index]);
            if cost < minimum - 1e-12 { minimum = cost; selected = index; }
        }
        kept.remove(selected);
    }
    kept
}

#[tauri::command]
pub fn autosave_write(project_path: String, bytes: Vec<u8>, created_at: u64, interval_ms: u64, max_versions: usize) -> Result<BackupWriteResult, String> {
    let _lock = LOCK.lock().map_err(message)?;
    if interval_ms == 0 || max_versions == 0 { return Err("自动保存间隔和历史份数必须为正整数".into()); }
    let (project, directory) = project_directory(&project_path, true)?;
    let _history = lock_history(&directory, true)?;
    let mut manifest = load_manifest(&project, &directory)?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    if let Some(previous) = manifest.records.first().filter(|record| record.hash == hash) {
        if let Ok(path) = record_path(&directory, previous, false) {
            if let Ok(existing) = fs::read(path) {
                if format!("{:x}", Sha256::digest(&existing)) == hash {
                    return Ok(BackupWriteResult { records: manifest.records, warning: None });
                }
            }
        }
    }
    let id = unique_id();
    let extension = project.extension().and_then(|value| value.to_str()).unwrap_or("txt").to_ascii_lowercase();
    let record = BackupRecord { file_name: format!("backup-{}-{}.{}", created_at, id, extension), id, created_at, hash };
    let destination = record_path(&directory, &record, true)?;
    atomic_write(&destination, &bytes)?;
    manifest.records.insert(0, record.clone());
    manifest.latest_id = Some(record.id.clone());
    // Publish a durable recovery point before considering any old-file deletion.
    if let Err(error) = store_manifest(&directory, &manifest) {
        if record_path(&directory, &record, false).is_ok() { let _ = fs::remove_file(&destination); }
        return Err(error);
    }
    let kept = retain(&manifest.records, created_at, interval_ms, max_versions);
    let keep_ids: std::collections::HashSet<_> = kept.iter().map(|item| item.id.clone()).collect();
    manifest.retired.extend(manifest.records.iter().filter(|item| !keep_ids.contains(&item.id)).cloned());
    manifest.records = kept;
    if let Err(error) = store_manifest(&directory, &manifest) {
        return Ok(BackupWriteResult { records: load_manifest(&project, &directory)?.records,
            warning: Some(format!("历史整理未完成，旧副本仍保留：{error}")) });
    }
    let mut remaining = vec![];
    let mut errors = vec![];
    for old in &manifest.retired {
        let result = (|| {
            check_path(&directory, false)?;
            let file = record_path(&directory, old, true)?;
            if file.try_exists().map_err(message)? { fs::remove_file(file).map_err(message)?; }
            Ok::<(), String>(())
        })();
        if let Err(error) = result { remaining.push(old.clone()); errors.push(error); }
    }
    manifest.retired = remaining;
    if let Err(error) = store_manifest(&directory, &manifest) { errors.push(error); }
    Ok(BackupWriteResult { records: manifest.records,
        warning: if errors.is_empty() { None } else { Some(format!("部分旧历史未能整理：{}", errors.join("；"))) } })
}

#[tauri::command]
pub fn autosave_list(project_path: String) -> Result<Vec<BackupRecord>, String> {
    let _lock = LOCK.lock().map_err(message)?;
    let (project, directory) = project_directory(&project_path, false)?;
    if !directory.try_exists().map_err(message)? { return Ok(vec![]); }
    let _history = lock_history(&directory, false)?;
    Ok(load_manifest(&project, &directory)?.records)
}

#[tauri::command]
pub fn autosave_read(project_path: String, id: String) -> Result<Vec<u8>, String> {
    let _lock = LOCK.lock().map_err(message)?;
    let (project, directory) = project_directory(&project_path, false)?;
    if !directory.try_exists().map_err(message)? { return Err("没有找到恢复历史".into()); }
    let _history = lock_history(&directory, false)?;
    let manifest = load_manifest(&project, &directory)?;
    let record = manifest.records.iter().find(|record| record.id == id).ok_or("没有找到所选历史版本")?;
    let path = record_path(&directory, record, false)?;
    let bytes = fs::read(path).map_err(message)?;
    if format!("{:x}", Sha256::digest(&bytes)) != record.hash { return Err("恢复副本校验失败，文件可能已损坏".into()); }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Sandbox(PathBuf);
    impl Sandbox {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("jpeditor-backup-test-{}", unique_id()));
            fs::create_dir(&path).unwrap();
            Self(fs::canonicalize(path).unwrap())
        }
        fn project(&self) -> String {
            let path = self.0.join("song.txt");
            fs::write(&path, b"formal").unwrap();
            path.to_string_lossy().into_owned()
        }
    }
    fn safe_test_tree(path: &Path) -> bool {
        let Ok(metadata) = fs::symlink_metadata(path) else { return false; };
        if is_reparse(&metadata) { return false; }
        if !metadata.is_dir() { return true; }
        let Ok(mut entries) = fs::read_dir(path) else { return false; };
        entries.all(|entry| entry.map(|entry| safe_test_tree(&entry.path())).unwrap_or(false))
    }
    impl Drop for Sandbox {
        fn drop(&mut self) {
            // Failed link/junction tests deliberately leave their sandbox for inspection.
            if self.0.is_absolute() && self.0.file_name().and_then(|name| name.to_str())
                .map(|name| name.starts_with("jpeditor-backup-test-")).unwrap_or(false)
                && safe_test_tree(&self.0) { let _ = fs::remove_dir_all(&self.0); }
        }
    }
    #[test]
    fn retention_real_candidates_and_boundaries() {
        let mut records = vec![];
        for tick in 1..=1440 {
            let now = tick * 120_000;
            records.insert(0, BackupRecord { id: format!("{:x}", tick), file_name: "unused.txt".into(), created_at: now, hash: String::new() });
            records = retain(&records, now, 120_000, 10);
            assert!(records.len() <= 10);
            assert_eq!(records[0].created_at, now);
            assert!(records.iter().all(|record| now - record.created_at <= DAY_MS));
            if tick == 30 {
                assert_eq!(records.iter().map(|record| (now - record.created_at) / 60_000).collect::<Vec<_>>(), vec![0,2,4,6,10,14,18,26,42,58]);
            }
        }
    }
    #[test]
    fn copies_do_not_overwrite_formal_or_unmanaged_files() {
        let root = Sandbox::new();
        let project = root.project();
        let first = autosave_write(project.clone(), b"first".to_vec(), 120_000, 120_000, 1).unwrap();
        let (_, directory) = project_directory(&project, false).unwrap();
        let unrelated = directory.join("user-note.txt");
        fs::write(&unrelated, b"keep").unwrap();
        let second = autosave_write(project.clone(), b"second".to_vec(), 240_000, 120_000, 1).unwrap();
        assert_eq!(second.records.len(), 1);
        assert_eq!(fs::read(&project).unwrap(), b"formal");
        assert_eq!(fs::read(&unrelated).unwrap(), b"keep");
        assert!(!directory.join(&first.records[0].file_name).exists());
        assert_eq!(autosave_read(project, second.records[0].id.clone()).unwrap(), b"second");
    }
    #[test]
    fn a_missing_oldest_copy_does_not_evict_the_remaining_valid_backup() {
        let root = Sandbox::new();
        let project = root.project();
        let first = autosave_write(project.clone(), b"first".to_vec(), 120_000, 120_000, 2).unwrap();
        let (_, directory) = project_directory(&project, false).unwrap();
        autosave_write(project.clone(), b"second".to_vec(), 240_000, 120_000, 2).unwrap();
        let moved = root.0.join("saved-elsewhere.txt");
        fs::rename(directory.join(&first.records[0].file_name), &moved).unwrap();
        let third = autosave_write(project.clone(), b"third".to_vec(), 360_000, 120_000, 2).unwrap();
        let listed = autosave_list(project.clone()).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(third.records.len(), listed.len());
        assert_eq!(autosave_read(project.clone(), listed[0].id.clone()).unwrap(), b"third");
        assert_eq!(autosave_read(project.clone(), listed[1].id.clone()).unwrap(), b"second");
        assert_eq!(fs::read(moved).unwrap(), b"first");
        assert_eq!(fs::read(project).unwrap(), b"formal");
    }
    #[test]
    fn equal_timestamps_compare_against_the_last_committed_bytes() {
        let root = Sandbox::new();
        let project = root.project();
        let mut last_id = String::new();
        for (index, bytes) in [b"first".as_slice(), b"second", b"first", b"first"].into_iter().enumerate() {
            let result = autosave_write(project.clone(), bytes.to_vec(), 1000, 1000, 4).unwrap();
            assert_eq!(result.records.len(), (index + 1).min(3));
            let id = &result.records[0].id;
            assert_eq!(*id == last_id, index == 3);
            assert_eq!(autosave_read(project.clone(), id.clone()).unwrap(), bytes);
            assert_eq!(autosave_list(project.clone()).unwrap()[0].id, *id);
            last_id = id.clone();
        }
    }

    #[test]
    fn legacy_history_can_be_read_without_creating_a_lock_file() {
        let root = Sandbox::new();
        let project = root.project();
        autosave_write(project.clone(), b"first".to_vec(), 1000, 1000, 2).unwrap();
        let result = autosave_write(project.clone(), b"saved".to_vec(), 2000, 1000, 2).unwrap();
        let (_, directory) = project_directory(&project, false).unwrap();
        let path = directory.join("manifest.json");
        let mut legacy: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        legacy.as_object_mut().unwrap().remove("latest_id");
        // Older first-stage manifests appended the newest copy before publishing the retention order.
        legacy["records"].as_array_mut().unwrap().reverse();
        fs::write(path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let lock = directory.join(".history.lock");
        if lock.exists() { fs::rename(&lock, root.0.join("unused-lock")).unwrap(); }
        let list = autosave_list(project.clone()).unwrap();
        assert_eq!(list[0].id, result.records[0].id);
        assert_eq!(autosave_read(project.clone(), list[0].id.clone()).unwrap(), b"saved");
        assert!(!lock.exists());
        let same = autosave_write(project, b"saved".to_vec(), 3000, 1000, 3).unwrap();
        assert_eq!(same.records.len(), 2);
        assert_eq!(same.records[0].id, result.records[0].id);
    }

    #[test]
    fn out_of_order_snapshot_times_keep_the_last_commit_even_at_capacity_one() {
        for limit in [1, 4] {
            let root = Sandbox::new();
            let project = root.project();
            let first = autosave_write(project.clone(), b"A".to_vec(), 9000, 1000, limit).unwrap();
            let second = autosave_write(project.clone(), b"B".to_vec(), 1000, 1000, limit).unwrap();
            assert_eq!(second.records.len(), 2.min(limit));
            let latest = autosave_list(project.clone()).unwrap().remove(0);
            assert_eq!(latest.id, second.records[0].id);
            assert_eq!(latest.created_at, 1000);
            assert_eq!(autosave_read(project.clone(), latest.id.clone()).unwrap(), b"B");
            let retry = autosave_write(project.clone(), b"B".to_vec(), 9100, 1000, limit).unwrap();
            assert_eq!(retry.records.len(), second.records.len());
            assert_eq!(retry.records[0].id, latest.id);
            let third = autosave_write(project.clone(), b"A".to_vec(), 9200, 1000, limit).unwrap();
            assert_eq!(third.records.len(), 3.min(limit));
            assert_ne!(third.records[0].id, first.records[0].id);
            assert_eq!(autosave_read(project, third.records[0].id.clone()).unwrap(), b"A");
        }
    }

    #[test]
    fn independent_editors_keep_concurrent_revisions() {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};
        const PROJECT: &str = "YUANQIN_AUTOSAVE_TEST_PROJECT";
        const WORKER: &str = "YUANQIN_AUTOSAVE_TEST_WORKER";
        const COUNT: usize = 4;
        if let (Some(project), Ok(worker)) = (std::env::var_os(PROJECT), std::env::var(WORKER)) {
            let project = PathBuf::from(project);
            let root = project.parent().unwrap();
            assert_eq!(root.parent(), Some(fs::canonicalize(std::env::temp_dir()).unwrap().as_path()));
            assert!(root.file_name().unwrap().to_string_lossy().starts_with("jpeditor-backup-test-"));
            let worker: usize = worker.parse().unwrap();
            assert!(worker < COUNT);
            assert_eq!(fs::read(&project).unwrap(), b"formal");
            fs::write(root.join(format!("ready-{worker}")), b"ready").unwrap();
            for index in 0..COUNT {
                let revision = format!("{worker}-{index}");
                let result = autosave_write(project.to_string_lossy().into_owned(), revision.into_bytes(),
                    (worker * COUNT + index) as u64, 1000, COUNT * COUNT).unwrap();
                assert!(result.warning.is_none());
            }
            return;
        }

        let root = Sandbox::new();
        let project = root.project();
        let (_, directory) = project_directory(&project, true).unwrap();
        let held = OpenOptions::new().read(true).write(true).create(true).truncate(false)
            .open(directory.join(".history.lock")).unwrap();
        held.lock().unwrap();
        let children: Vec<_> = (0..COUNT).map(|worker| {
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "autosave::tests::independent_editors_keep_concurrent_revisions"])
                .env(PROJECT, &project).env(WORKER, worker.to_string())
                .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap()
        }).collect();
        let deadline = Instant::now() + Duration::from_secs(30);
        let all_ready = loop {
            if (0..COUNT).all(|worker| root.0.join(format!("ready-{worker}")).exists()) { break true; }
            if Instant::now() >= deadline { break false; }
            std::thread::sleep(Duration::from_millis(10));
        };
        let published_early = directory.join("manifest.json").exists();
        drop(held);
        let outputs: Vec<_> = children.into_iter().map(|child| child.wait_with_output().unwrap()).collect();
        assert!(all_ready, "backup writer did not reach the shared lock");
        assert!(!published_early, "a writer changed history while another editor held its lock");
        for output in outputs {
            assert!(output.status.success(), "{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        }
        let records = autosave_list(project.clone()).unwrap();
        assert_eq!(records.len(), COUNT * COUNT);
        let mut revisions = std::collections::HashSet::new();
        for record in records {
            revisions.insert(String::from_utf8(autosave_read(project.clone(), record.id).unwrap()).unwrap());
        }
        for worker in 0..COUNT {
            for index in 0..COUNT { assert!(revisions.contains(&format!("{worker}-{index}"))); }
        }
        assert_eq!(fs::read(project).unwrap(), b"formal");
    }

    #[test]
    fn invalid_paths_and_corrupt_manifest_are_not_deleted() {
        let root = Sandbox::new();
        assert!(project_directory("relative.txt", true).is_err());
        let child = root.0.join("nested");
        fs::create_dir(&child).unwrap();
        // PathBuf::join can normalize '..' on canonical Windows paths before the command sees it.
        let separator = std::path::MAIN_SEPARATOR;
        let input = format!("{}{separator}..{separator}outside.txt", child.display());
        assert!(project_directory(&input, true).is_err());
        assert!(!root.0.join("outside.txt.autosave").exists());
        let project = root.project();
        let first = autosave_write(project.clone(), b"first".to_vec(), 120_000, 120_000, 1).unwrap();
        let (path, directory) = project_directory(&project, false).unwrap();
        let mut manifest = load_manifest(&path, &directory).unwrap();
        manifest.records[0].file_name = "../outside.txt".into();
        store_manifest(&directory, &manifest).unwrap();
        assert!(autosave_write(project, b"new".to_vec(), DAY_MS * 2, 120_000, 1).is_err());
        assert!(directory.join(&first.records[0].file_name).exists());
    }
    #[test]
    fn corrupted_recovery_is_rejected_and_can_be_replaced() {
        let root = Sandbox::new();
        let project = root.project();
        let first = autosave_write(project.clone(), b"first".to_vec(), 120_000, 120_000, 1).unwrap();
        let (_, directory) = project_directory(&project, false).unwrap();
        fs::write(directory.join(&first.records[0].file_name), b"corrupt").unwrap();
        assert!(autosave_read(project.clone(), first.records[0].id.clone()).is_err());
        let repaired = autosave_write(project.clone(), b"first".to_vec(), 240_000, 120_000, 1).unwrap();
        assert_ne!(repaired.records[0].id, first.records[0].id);
        assert_eq!(autosave_read(project, repaired.records[0].id.clone()).unwrap(), b"first");
    }
    #[cfg(windows)]
    #[test]
    fn failed_manifest_publication_preserves_previous_recovery() {
        let root = Sandbox::new();
        let project = root.project();
        let first = autosave_write(project.clone(), b"first".to_vec(), 120_000, 120_000, 1).unwrap();
        let (_, directory) = project_directory(&project, false).unwrap();
        let manifest = directory.join("manifest.json");
        let original_bytes = fs::read(&manifest).unwrap();
        let file_names = || fs::read_dir(&directory).unwrap()
            .map(|entry| entry.unwrap().file_name()).collect::<std::collections::BTreeSet<_>>();
        let original_names = file_names();
        let original = fs::metadata(&manifest).unwrap().permissions();
        let mut read_only = original.clone();
        read_only.set_readonly(true);
        fs::set_permissions(&manifest, read_only).unwrap();
        let result = autosave_write(project.clone(), b"second".to_vec(), DAY_MS * 2, 120_000, 1);
        fs::set_permissions(&manifest, original).unwrap();
        assert!(result.is_err());
        assert_eq!(fs::read(&manifest).unwrap(), original_bytes);
        assert_eq!(file_names(), original_names);
        assert_eq!(fs::read(&project).unwrap(), b"formal");
        assert!(directory.join(&first.records[0].file_name).exists());
        assert_eq!(autosave_read(project, first.records[0].id.clone()).unwrap(), b"first");
    }
    #[test]
    fn symlink_or_junction_is_rejected() {
        let root = Sandbox::new();
        let project = root.project();
        let (_, directory) = project_directory(&project, false).unwrap();
        let other = root.0.join("other");
        fs::create_dir(&other).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, &directory).unwrap();
        #[cfg(windows)]
        {
            // Junctions require no elevated symlink privilege on Windows.
            let result = std::process::Command::new("cmd").args(["/c", "mklink", "/J"])
                .arg(&directory).arg(&other).output().unwrap();
            assert!(result.status.success());
        }
        assert!(project_directory(&project, true).is_err());
        let _ = fs::remove_dir(&directory);
    }
}
