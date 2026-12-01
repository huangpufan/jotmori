use super::{err, Result};
use std::{
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
};

pub(super) fn suffix(path: &Path, ending: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(ending);
    name.into()
}

#[derive(Clone, Copy)]
pub enum ExistingFile {
    Replace,
    Refuse,
}

// Exclusive creation keeps concurrent publishers from unlinking one another's work.
pub(crate) struct Temp(pub(crate) PathBuf);
impl Temp {
    pub(crate) fn create(target: &Path) -> Result<(Self, File)> {
        let path = target.with_file_name(format!(".jotmori-{}.tmp", uuid::Uuid::new_v4()));
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(err)?;
        }
        let f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(err)?;
        Ok((Self(path), f))
    }
    pub(crate) fn publish(self, target: &Path, existing: ExistingFile) -> Result<()> {
        if let ExistingFile::Refuse = existing {
            return publish_new(self, target);
        }
        fs::rename(&self.0, target).map_err(err)?;
        self.after_rename();
        Ok(())
    }

    fn remove_sidecars(&self) {
        for ext in ["-wal", "-shm", "-journal"] {
            let _ = fs::remove_file(suffix(&self.0, ext));
        }
    }

    fn after_rename(mut self) {
        self.remove_sidecars();
        // The former staging name is now available to another owner.
        self.0.clear();
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            self.remove_sidecars();
            let _ = fs::remove_file(&self.0);
        }
    }
}

// The destination can become occupied during verification. Publish without replacing a new owner.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(super) fn publish_new(temp: Temp, target: &Path) -> Result<()> {
    use std::{
        ffi::{c_char, c_int, c_uint, CString},
        os::unix::ffi::OsStrExt,
    };
    unsafe extern "C" {
        fn renameat2(
            old_dir: c_int,
            old: *const c_char,
            new_dir: c_int,
            new: *const c_char,
            flags: c_uint,
        ) -> c_int;
    }
    const AT_FDCWD: c_int = -100;
    const RENAME_NOREPLACE: c_uint = 1;
    let from = CString::new(temp.0.as_os_str().as_bytes()).map_err(err)?;
    let to = CString::new(target.as_os_str().as_bytes()).map_err(err)?;
    // SAFETY: both paths are valid C strings for the duration of the syscall.
    if unsafe {
        renameat2(
            AT_FDCWD,
            from.as_ptr(),
            AT_FDCWD,
            to.as_ptr(),
            RENAME_NOREPLACE,
        )
    } != 0
    {
        return Err(err(io::Error::last_os_error()));
    }
    temp.after_rename();
    Ok(())
}

#[cfg(windows)]
pub(super) fn publish_new(temp: Temp, target: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileW(from: *const u16, to: *const u16) -> i32;
    }
    let from = fs::canonicalize(&temp.0).map_err(err)?;
    let to = from.with_file_name(target.file_name().ok_or("缺少还原目标文件名")?);
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    };
    let (from, to) = (wide(&from), wide(&to));
    // SAFETY: MoveFileW receives two NUL-terminated paths and refuses to replace a file.
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        return Err(err(io::Error::last_os_error()));
    }
    temp.after_rename();
    Ok(())
}

#[cfg(not(any(windows, all(target_os = "linux", target_env = "gnu"))))]
pub(super) fn publish_new(temp: Temp, target: &Path) -> Result<()> {
    // A new directory entry is published atomically; Temp then unlinks the staging name.
    fs::hard_link(&temp.0, target).map_err(err)
}

pub(super) fn size_if_present(path: &Path) -> Result<u64> {
    match fs::metadata(path) {
        Ok(m) => Ok(m.len()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(err(e)),
    }
}

pub(super) fn entry_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(err(e)),
    }
}

pub(super) fn no_sidecars(path: &Path) -> Result<()> {
    for ext in ["-wal", "-shm", "-journal"] {
        if entry_exists(&suffix(path, ext))? {
            return Err(format!("目标存在 SQLite 日志文件：{}", path.display()));
        }
    }
    Ok(())
}
/// Windows compares filesystem names ordinally, including non-ASCII UTF-16 names.
#[cfg(windows)]
pub fn windows_name_eq(left: &std::ffi::OsStr, right: &std::ffi::OsStr) -> bool {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CompareStringOrdinal(
            left: *const u16,
            left_len: i32,
            right: *const u16,
            right_len: i32,
            ignore_case: i32,
        ) -> i32;
    }
    let left: Vec<_> = left.encode_wide().collect();
    let right: Vec<_> = right.encode_wide().collect();
    // SAFETY: both UTF-16 slices outlive the call. Windows paths fit in i32.
    unsafe {
        CompareStringOrdinal(
            left.as_ptr(),
            left.len() as i32,
            right.as_ptr(),
            right.len() as i32,
            1,
        ) == 2 // CSTR_EQUAL
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        windows_name_eq(left.as_os_str(), right.as_os_str())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

// Resolve existing aliases before predicting the names of missing descendants.
// Directory creation belongs to Temp::create, after every collision check.
pub(super) fn protect_source(src: &Path, dest: &Path) -> Result<()> {
    let source = fs::canonicalize(src).map_err(err)?;
    let name = dest.file_name().ok_or("无效的目标文件名")?;
    fn parent(path: &Path) -> &Path {
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."))
    }
    let mut ancestor = parent(dest);
    let mut missing = Vec::new();
    let mut target = loop {
        match fs::canonicalize(ancestor) {
            Ok(dir) => break dir,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                missing.push(ancestor.file_name().ok_or("无效的目标目录")?);
                ancestor = parent(ancestor);
            }
            Err(e) => return Err(err(e)),
        }
    };
    target.extend(missing.into_iter().rev());
    target.push(name);
    let canonical = if dest.try_exists().map_err(err)? {
        Some(fs::canonicalize(dest).map_err(err)?)
    } else {
        None
    };
    for ext in ["", "-wal", "-shm", "-journal"] {
        let protected = suffix(&source, ext);
        if target
            .ancestors()
            .chain(canonical.as_deref())
            .any(|p| same_path(&protected, p))
        {
            return Err("目标与源数据库冲突".into());
        }
    }
    Ok(())
}

#[cfg(all(
    target_os = "linux",
    target_pointer_width = "64",
    any(target_arch = "x86_64", target_arch = "aarch64"),
    any(target_env = "gnu", target_env = "musl")
))]
pub(super) fn free_space(path: &Path) -> Result<u64> {
    use std::{
        ffi::{c_char, c_int, CString},
        os::unix::ffi::OsStrExt,
    };
    // LP64 Linux statvfs layout on the desktop architectures selected above.
    #[repr(C)]
    #[derive(Default)]
    struct StatVfs {
        block_size: u64,
        fragment_size: u64,
        blocks: u64,
        blocks_free: u64,
        blocks_available: u64,
        file_counts: [u64; 3],
        fsid: u64,
        flags: u64,
        name_max: u64,
        reserved: [c_int; 6],
    }
    unsafe extern "C" {
        fn statvfs(path: *const c_char, info: *mut StatVfs) -> c_int;
    }
    let path = CString::new(path.as_os_str().as_bytes()).map_err(err)?;
    let mut info = StatVfs::default();
    // SAFETY: the NUL-terminated path and writable C struct outlive this call.
    if unsafe { statvfs(path.as_ptr(), &mut info) } != 0 {
        return Err(err(io::Error::last_os_error()));
    }
    Ok(info.fragment_size.saturating_mul(info.blocks_available))
}

#[cfg(all(
    unix,
    not(all(
        target_os = "linux",
        target_pointer_width = "64",
        any(target_arch = "x86_64", target_arch = "aarch64"),
        any(target_env = "gnu", target_env = "musl")
    ))
))]
pub(super) fn free_space(path: &Path) -> Result<u64> {
    // POSIX df reports the space available to this user, including quotas/reserved blocks.
    let out = std::process::Command::new("df")
        .env("LC_ALL", "C")
        .arg("-Pk")
        .arg(fs::canonicalize(path).map_err(err)?)
        .output()
        .map_err(err)?;
    if !out.status.success() {
        return Err(format!(
            "无法查询可用磁盘空间：{}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    let text = String::from_utf8(out.stdout).map_err(err)?;
    let mut fields = text.lines().nth(1).unwrap_or("").split_whitespace();
    let mut prev = "";
    for word in fields.by_ref() {
        if word
            .strip_suffix('%')
            .and_then(|v| v.parse::<i32>().ok())
            .is_some()
        {
            if let Ok(blocks) = prev.parse::<u64>() {
                return Ok(blocks.saturating_mul(1024));
            }
        }
        prev = word;
    }
    Err("无法读取可用磁盘空间".into())
}
#[cfg(windows)]
pub(super) fn free_space(path: &Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let absolute = fs::canonicalize(path).map_err(err)?;
    let directory: Vec<u16> = absolute
        .parent()
        .ok_or("数据库缺少父目录")?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut bytes = 0;
    // SAFETY: directory is NUL terminated and bytes is a writable ULARGE_INTEGER.
    if unsafe {
        GetDiskFreeSpaceExW(
            directory.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(err(io::Error::last_os_error()));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropping_staging_removes_all_sqlite_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let (temp, file) = Temp::create(&dir.path().join("out")).unwrap();
        drop(file);
        for ext in ["-wal", "-shm", "-journal"] {
            fs::write(suffix(&temp.0, ext), b"staged").unwrap();
        }
        drop(temp);
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn protects_future_wal_with_different_case() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("notes.db");
        fs::write(&src, b"live").unwrap();
        assert!(protect_source(&src, &dir.path().join("NOTES.DB-WAL")).is_err());
    }
}
