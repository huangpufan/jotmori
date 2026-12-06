use super::{
    atomic_fs::{protect_source, Temp},
    err, ExistingFile, Result,
};
use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;
use std::{
    collections::HashSet,
    fs::File,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
};

#[derive(Debug, Serialize)]
pub struct ExportReport {
    pub path: PathBuf,
    pub bytes: u64,
    pub notes_count: i64,
}

fn atomic_export(
    path: &Path,
    existing: ExistingFile,
    conn: &Connection,
    write: impl FnOnce(&mut BufWriter<File>) -> Result<i64>,
) -> Result<ExportReport> {
    if let Some(src) = conn.path().filter(|s| !s.is_empty()) {
        protect_source(Path::new(src), path)?;
    }
    let (temp, file) = Temp::create(path)?;
    let mut out = BufWriter::new(file);
    let notes_count = write(&mut out)?;
    out.flush().map_err(err)?;
    out.get_ref().sync_all().map_err(err)?;
    let bytes = out.get_ref().metadata().map_err(err)?.len();
    drop(out);
    temp.publish(path, existing)?;
    Ok(ExportReport {
        path: path.into(),
        bytes,
        notes_count,
    })
}
pub fn export_note_markdown(
    conn: &Connection,
    note_id: &str,
    dest_path: &Path,
) -> Result<ExportReport> {
    export_note_markdown_with_policy(conn, note_id, dest_path, ExistingFile::Replace)
}

pub fn export_note_markdown_with_policy(
    conn: &Connection,
    note_id: &str,
    dest_path: &Path,
    existing: ExistingFile,
) -> Result<ExportReport> {
    let content: String = conn
        .query_row("SELECT content FROM notes WHERE id=?1", [note_id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(err)?
        .ok_or("便签不存在")?;
    atomic_export(dest_path, existing, conn, |out| {
        out.write_all(content.as_bytes()).map_err(err)?;
        Ok(1)
    })
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = (crc >> 1) ^ (0xedb88320 & (0u32.wrapping_sub(crc & 1)));
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};
fn crc32(bytes: &[u8]) -> u32 {
    !bytes.iter().fold(!0u32, |crc, b| {
        CRC_TABLE[((crc as u8) ^ b) as usize] ^ (crc >> 8)
    })
}

struct StoredZip<'a> {
    out: &'a mut BufWriter<File>,
    directory: Vec<u8>,
    entries: u16,
    offset: u64,
}
fn u16le(out: &mut Vec<u8>, n: u16) {
    out.extend(n.to_le_bytes());
}
fn u32le(out: &mut Vec<u8>, n: u32) {
    out.extend(n.to_le_bytes());
}
fn zip32(n: u64) -> Result<u32> {
    if n >= u32::MAX as u64 {
        Err("超过 ZIP32 大小限制".into())
    } else {
        Ok(n as u32)
    }
}
impl StoredZip<'_> {
    fn entry(&mut self, name: &str, data: &[u8]) -> Result<()> {
        if self.entries == u16::MAX - 1 {
            return Err("超过 ZIP32 条目数限制".into());
        }
        let offset = zip32(self.offset)?;
        let size = zip32(data.len() as u64)?;
        let mut common = Vec::with_capacity(26);
        for n in [20, 0x0800, 0, 0, 33] {
            u16le(&mut common, n);
        } // UTF-8, stored, 1980-01-01
        for n in [crc32(data), size, size] {
            u32le(&mut common, n);
        }
        u16le(&mut common, u16::try_from(name.len()).map_err(err)?);
        u16le(&mut common, 0); // extra length
        self.out
            .write_all(&0x04034b50u32.to_le_bytes())
            .map_err(err)?;
        self.out.write_all(&common).map_err(err)?;
        self.out.write_all(name.as_bytes()).map_err(err)?;
        self.out.write_all(data).map_err(err)?;
        self.offset += 4 + common.len() as u64 + name.len() as u64 + u64::from(size);
        let dir = &mut self.directory;
        u32le(dir, 0x02014b50);
        u16le(dir, 20);
        dir.extend(common);
        for _ in 0..3 {
            u16le(dir, 0);
        } // comment, disk, internal attributes
        u32le(dir, 0);
        u32le(dir, offset);
        dir.extend(name.as_bytes());
        self.entries += 1;
        Ok(())
    }
    fn finish(self) -> Result<()> {
        let offset = zip32(self.offset)?;
        let size = zip32(self.directory.len() as u64)?;
        zip32(u64::from(offset) + u64::from(size) + 22)?;
        let mut end = Vec::with_capacity(22);
        u32le(&mut end, 0x06054b50);
        for n in [0, 0, self.entries, self.entries] {
            u16le(&mut end, n);
        }
        u32le(&mut end, size);
        u32le(&mut end, offset);
        u16le(&mut end, 0);
        self.out.write_all(&self.directory).map_err(err)?;
        self.out.write_all(&end).map_err(err)
    }
}
pub fn is_windows_reserved_device_stem(name: &str) -> bool {
    let device = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_uppercase();
    ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&device.as_str())
        || ["COM", "LPT"].iter().any(|p| {
            device.strip_prefix(p).is_some_and(|n| {
                [
                    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³",
                ]
                .contains(&n)
            })
        })
}

fn archive_name(title: &str, id: &str, trashed: bool, used: &mut HashSet<String>) -> String {
    let mut safe = String::new();
    for c in title.trim().chars() {
        if safe.len() + c.len_utf8() > 200 {
            break;
        }
        safe.push(if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
            '_'
        } else {
            c
        });
    }
    let safe = safe.trim_matches(['.', ' ']);
    let mut base = if safe.is_empty() {
        "未命名".into()
    } else {
        safe.to_owned()
    };
    if is_windows_reserved_device_stem(safe) {
        base.insert(0, '_');
    }
    let short: String = id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect();
    let folder = if trashed { "trash/" } else { "" };
    let stem = format!("{folder}{base}-{short}");
    let mut name = format!("{stem}.md");
    let mut serial = 1;
    while !used.insert(name.to_lowercase()) {
        serial += 1;
        name = format!("{stem}-{serial}.md");
    }
    name
}
pub fn export_all_zip(
    conn: &Connection,
    dest_zip: &Path,
    include_deleted: bool,
) -> Result<ExportReport> {
    export_all_zip_with_policy(conn, dest_zip, include_deleted, ExistingFile::Replace)
}

pub fn export_all_zip_with_policy(
    conn: &Connection,
    dest_zip: &Path,
    include_deleted: bool,
    existing: ExistingFile,
) -> Result<ExportReport> {
    atomic_export(dest_zip, existing, conn, |out| {
        let mut zip = StoredZip {
            out,
            directory: Vec::new(),
            entries: 0,
            offset: 0,
        };
        let mut used = HashSet::new();
        let mut notes = Vec::new();
        // One SELECT pins content, metadata and version counts to the same WAL snapshot.
        let mut stmt = conn.prepare("SELECT id,title,content,revision,updated_at,starred,deleted_at,
            (SELECT count(*) FROM versions WHERE note_id=notes.id) FROM notes WHERE deleted_at IS NULL OR ?1 ORDER BY id").map_err(err)?;
        let mut rows = stmt.query([include_deleted]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let id: String = row.get(0).map_err(err)?;
            let title: String = row.get(1).map_err(err)?;
            let content: &str = row.get_ref(2).map_err(err)?.as_str().map_err(err)?;
            let deleted_at: Option<i64> = row.get(6).map_err(err)?;
            let filename = archive_name(&title, &id, deleted_at.is_some(), &mut used);
            zip.entry(&filename, content.as_bytes())?;
            notes.push(serde_json::json!({ "id":id,"title":title,"filename":filename,
                "revision":row.get::<_,i64>(3).map_err(err)?, "updated_at":row.get::<_,i64>(4).map_err(err)?,
                "starred":row.get::<_,bool>(5).map_err(err)?, "deleted_at":deleted_at,"versions_count":row.get::<_,i64>(7).map_err(err)?
            }));
        }
        let count = notes.len() as i64;
        zip.entry(
            "manifest.json",
            &serde_json::to_vec_pretty(&serde_json::json!({"notes":notes})).map_err(err)?,
        )?;
        zip.finish()?;
        Ok(count)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_names_escape_zero_numbered_windows_devices() {
        for title in ["COM0.ext", "lpt0.ext"] {
            assert!(archive_name(title, "id", false, &mut HashSet::new()).starts_with('_'));
        }
    }
}
