//! Cross-volume file Move. Both objects stay protected through verification
//! and source disposition on Windows. Unix rechecks descriptor identity and
//! version before unlinkat; concurrent writers cannot be excluded there.
use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};
#[cfg(windows)]
use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::*};

pub(crate) fn is_cross_volume(error: &anyhow::Error) -> bool {
    error.chain().any(|e| {
        let is_io = e
            .downcast_ref::<std::io::Error>()
            .is_some_and(is_cross_volume_io);
        #[cfg(windows)]
        {
            is_io
                || e.downcast_ref::<windows::core::Error>()
                    .is_some_and(|e| e.code().0 as u32 == 0x80070011)
        }
        #[cfg(not(windows))]
        {
            is_io
        }
    })
}

pub(crate) fn is_cross_volume_io(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    let code = libc::EXDEV;
    #[cfg(windows)]
    let code = 17;
    error.raw_os_error() == Some(code)
}

#[cfg(windows)]
pub(crate) fn disposition(file: &File) -> Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: a live DELETE-capable handle and a correctly sized input buffer.
    unsafe {
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of_val(&info) as u32,
        )?;
    }
    Ok(())
}

#[cfg(windows)]
fn publish(file: &File, destination: &Path, overwrite: bool) -> Result<()> {
    let name: Vec<u16> = super::long_path(destination)?
        .as_os_str()
        .encode_wide()
        .collect();
    let length = std::mem::offset_of!(FILE_RENAME_INFO, FileName) + (name.len() + 1) * 2;
    let mut storage = vec![0u64; length.div_ceil(8)];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: u64 storage supplies alignment and enough space for the header
    // and variable UTF-16 name. The zeroed trailing word terminates the name.
    unsafe {
        (*info).Anonymous.ReplaceIfExists = overwrite;
        (*info).FileNameLength = u32::try_from(name.len() * 2)?;
        std::ptr::copy_nonoverlapping(
            name.as_ptr(),
            std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
            name.len(),
        );
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileRenameInfo,
            info.cast(),
            u32::try_from(length)?,
        )?;
    }
    Ok(())
}

fn hash(file: &mut File) -> Result<(u64, [u8; 32])> {
    file.seek(SeekFrom::Start(0))?;
    let mut digest = Sha256::new();
    let mut count = 0;
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        count += n as u64;
        digest.update(&buffer[..n]);
    }
    Ok((count, digest.finalize().into()))
}

pub(crate) struct StagedMove {
    #[cfg(unix)]
    source: std::path::PathBuf,
    destination: std::path::PathBuf,
    #[cfg(unix)]
    stage: std::path::PathBuf,
    input: File,
    output: File,
    #[cfg(unix)]
    metadata: std::fs::Metadata,
    #[cfg(unix)]
    copied: (u64, [u8; 32]),
    #[cfg(unix)]
    stage_metadata: std::fs::Metadata,
    published: bool,
}

impl Drop for StagedMove {
    fn drop(&mut self) {
        if !self.published {
            #[cfg(windows)]
            let _ = disposition(&self.output);
            #[cfg(unix)]
            if let Ok(meta) = self.output.metadata() {
                let _ = super::unix_file::remove(&self.stage, &self.output, &meta);
            }
        }
    }
}

impl StagedMove {
    pub(crate) fn copy_and_verify(
        source: std::path::PathBuf,
        destination: std::path::PathBuf,
    ) -> Result<Self> {
        Self::copy_and_verify_with_hook(source, destination, |_, _| Ok(()))
    }

    fn copy_and_verify_with_hook(
        source: std::path::PathBuf,
        destination: std::path::PathBuf,
        before_verify: impl FnOnce(&File, &mut File) -> Result<()>,
    ) -> Result<Self> {
        use super::filesystem_safety::ensure_path_no_reparse_points_now;
        ensure_path_no_reparse_points_now(&source)?;
        ensure_path_no_reparse_points_now(&destination)?;
        // READ + DELETE; deny external writes, rename and deletion for the entire operation.
        #[cfg(windows)]
        let mut input = OpenOptions::new()
            .read(true)
            .access_mode(0x80010000)
            .share_mode(1)
            .custom_flags(0x00200000)
            .open(&source)?;
        #[cfg(unix)]
        let mut input = super::unix_file::open(&source)?;
        let metadata = input.metadata()?;
        anyhow::ensure!(
            metadata.is_file(),
            "Verified cross-volume Move requires a regular file"
        );
        let parent = destination.parent().context("Destination has no parent")?;
        let stage = parent.join(format!(".ftpeach-move-{}.part", uuid::Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(windows)]
        options
            .access_mode(0xc0010000)
            .share_mode(1)
            .custom_flags(0x00200000);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW).mode(0o600);
        }
        let mut output = options.open(&stage)?;
        #[cfg(unix)]
        let stage_metadata = output.metadata()?;
        let copy_result = (|| -> Result<(u64, [u8; 32])> {
            let mut digest = Sha256::new();
            let mut count = 0;
            let mut buffer = vec![0u8; 1024 * 1024];
            loop {
                let n = input.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                output.write_all(&buffer[..n])?;
                count += n as u64;
                digest.update(&buffer[..n]);
            }
            anyhow::ensure!(count == metadata.len(), "Source changed during Move");
            let copied: (u64, [u8; 32]) = (count, digest.finalize().into());
            if let Ok(modified) = metadata.modified() {
                output.set_modified(modified)?;
            }
            #[cfg(unix)]
            output.set_permissions(metadata.permissions())?;
            output.sync_all()?;
            before_verify(&input, &mut output)?;
            anyhow::ensure!(
                hash(&mut output)? == copied,
                "Destination verification failed; source retained"
            );
            // Windows holds `input` with `FILE_SHARE_READ` only (no write/delete sharing),
            // so external writers cannot mutate it mid-move. Unix has no mandatory sharing
            // lock and must re-hash `input` before deleting the source.
            #[cfg(not(windows))]
            anyhow::ensure!(
                hash(&mut input)? == copied,
                "Source changed; source retained"
            );
            Ok(copied)
        })();
        match copy_result {
            Ok(_copied) => Ok(Self {
                #[cfg(unix)]
                source,
                destination,
                #[cfg(unix)]
                stage,
                input,
                output,
                #[cfg(unix)]
                metadata,
                #[cfg(unix)]
                copied: _copied,
                #[cfg(unix)]
                stage_metadata,
                published: false,
            }),
            Err(error) => {
                #[cfg(windows)]
                let cleanup = disposition(&output);
                #[cfg(unix)]
                let cleanup = super::unix_file::remove(&stage, &output, &output.metadata()?)
                    .map_err(anyhow::Error::from);
                if let Err(cleanup) = cleanup {
                    return Err(error.context(format!(
                        "Source retained; temporary file retained at {}: {cleanup}",
                        stage.display()
                    )));
                }
                Err(error)
            }
        }
    }

    pub(crate) fn commit_and_delete_source(mut self, overwrite: bool) -> Result<()> {
        use super::filesystem_safety::ensure_path_no_reparse_points_now;
        let operation = (|| -> Result<()> {
            ensure_path_no_reparse_points_now(&self.destination)?;
            #[cfg(windows)]
            publish(&self.output, &self.destination, overwrite)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let staged = super::unix_file::open(&self.stage)?.metadata()?;
                let source_now = super::unix_file::open(&self.source)?.metadata()?;
                anyhow::ensure!(
                    staged.dev() == self.stage_metadata.dev()
                        && staged.ino() == self.stage_metadata.ino(),
                    "Temporary copy replaced; source retained"
                );
                anyhow::ensure!(
                    self.metadata.dev() == source_now.dev()
                        && self.metadata.ino() == source_now.ino()
                        && self.metadata.mtime() == source_now.mtime()
                        && self.metadata.mtime_nsec() == source_now.mtime_nsec()
                        && self.metadata.len() == source_now.len(),
                    "Source changed; source retained"
                );
                if overwrite {
                    std::fs::rename(&self.stage, &self.destination)?;
                } else {
                    super::unix_file::rename_no_replace(&self.stage, &self.destination)?;
                }
            }
            self.published = true;
            // Windows keeps the published destination protected by its open handle.
            #[cfg(windows)]
            disposition(&self.input)
                .context("Verified copy retained, but source deletion failed")?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let target = super::unix_file::open(&self.destination)?;
                let actual = target.metadata()?;
                let expected = self.output.metadata()?;
                anyhow::ensure!(
                    actual.dev() == expected.dev()
                        && actual.ino() == expected.ino()
                        && hash(&mut self.output)? == self.copied,
                    "Destination changed; source retained"
                );
                super::unix_file::remove(&self.source, &self.input, &self.metadata)
                    .context("Verified copy retained, but source deletion failed")?;
            }
            Ok(())
        })();
        if let Err(error) = operation {
            if !self.published {
                #[cfg(windows)]
                let cleanup = disposition(&self.output);
                #[cfg(unix)]
                let cleanup =
                    super::unix_file::remove(&self.stage, &self.output, &self.output.metadata()?)
                        .map_err(anyhow::Error::from);
                self.published = true; // Drop does not need to retry cleanup.
                if let Err(cleanup) = cleanup {
                    #[cfg(unix)]
                    return Err(error.context(format!(
                        "Source retained; temporary file retained at {}: {cleanup}",
                        self.stage.display()
                    )));
                    #[cfg(windows)]
                    return Err(error.context(format!(
                        "Source retained; temporary file cleanup failed: {cleanup}"
                    )));
                }
            } else {
                return Err(error.context(format!(
                    "Verified destination retained at {}",
                    self.destination.display()
                )));
            }
            return Err(error);
        }
        Ok(())
    }
}

pub(crate) fn copy_verify_delete(source: &Path, destination: &Path, overwrite: bool) -> Result<()> {
    copy_with_hook(source, destination, overwrite, |_, _| Ok(()))
}

fn copy_with_hook(
    source: &Path,
    destination: &Path,
    overwrite: bool,
    before_verify: impl FnOnce(&File, &mut File) -> Result<()>,
) -> Result<()> {
    let staged = StagedMove::copy_and_verify_with_hook(
        source.to_path_buf(),
        destination.to_path_buf(),
        before_verify,
    )?;
    staged.commit_and_delete_source(overwrite)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
        let root =
            std::env::temp_dir().join(format!("ftpeach-verified-move-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        (root.clone(), root.join("source"), root.join("target"))
    }
    fn cleanup(root: &Path) {
        for entry in std::fs::read_dir(root).unwrap() {
            std::fs::remove_file(entry.unwrap().path()).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
    }
    #[test]
    fn verified_move_handles_large_and_empty_files() {
        for size in [0, 3 * 1024 * 1024 + 7] {
            let (root, source, target) = fixture();
            let bytes = vec![42; size];
            std::fs::write(&source, &bytes).unwrap();
            copy_with_hook(&source, &target, false, |_, _| {
                #[cfg(windows)]
                {
                    assert!(OpenOptions::new().write(true).open(&source).is_err());
                    assert!(std::fs::remove_file(&source).is_err());
                }
                Ok(())
            })
            .unwrap();
            assert!(!source.exists());
            assert_eq!(std::fs::read(&target).unwrap(), bytes);
            cleanup(&root);
        }
    }
    #[test]
    fn corrupt_copy_preserves_source_and_existing_target() {
        let (root, source, target) = fixture();
        std::fs::write(&source, b"source").unwrap();
        std::fs::write(&target, b"external").unwrap();
        assert!(
            copy_with_hook(&source, &target, true, |_, file| {
                file.seek(SeekFrom::Start(0))?;
                file.write_all(b"broken")?;
                Ok(())
            })
            .is_err()
        );
        assert_eq!(std::fs::read(&source).unwrap(), b"source");
        assert_eq!(std::fs::read(&target).unwrap(), b"external");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        cleanup(&root);
    }
    #[test]
    fn fallback_only_accepts_cross_volume_errors() {
        #[cfg(windows)]
        {
            assert!(is_cross_volume(
                &std::io::Error::from_raw_os_error(17).into()
            ));
            assert!(is_cross_volume(
                &windows::core::Error::from(windows::core::HRESULT(0x80070011u32 as i32)).into()
            ));
        }
        #[cfg(unix)]
        assert!(is_cross_volume(
            &std::io::Error::from_raw_os_error(libc::EXDEV).into()
        ));
        for code in [5, 32, 80, 112, 183] {
            assert!(!is_cross_volume(
                &std::io::Error::from_raw_os_error(code).into()
            ));
        }
    }
    #[test]
    fn collision_requires_explicit_overwrite() {
        let (root, source, target) = fixture();
        std::fs::write(&source, b"source").unwrap();
        std::fs::write(&target, b"external").unwrap();
        assert!(copy_verify_delete(&source, &target, false).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"source");
        assert_eq!(std::fs::read(&target).unwrap(), b"external");
        copy_verify_delete(&source, &target, true).unwrap();
        assert!(!source.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"source");
        cleanup(&root);
    }

    #[test]
    fn write_error_or_disk_full_preserves_source_and_cleans_up_staging() {
        let (root, source, target) = fixture();
        std::fs::write(&source, b"precious-data").unwrap();
        std::fs::write(&target, b"existing-target").unwrap();

        let err = copy_with_hook(&source, &target, true, |_, _| {
            Err(std::io::Error::new(std::io::ErrorKind::StorageFull, "disk full").into())
        })
        .expect_err("simulated storage full must abort move");
        assert!(err.to_string().contains("disk full"));
        assert_eq!(std::fs::read(&source).unwrap(), b"precious-data");
        assert_eq!(std::fs::read(&target).unwrap(), b"existing-target");
        // No leftover `.ftpeach-move-*.part` staging file.
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        cleanup(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_source_changed_or_replaced_during_move_is_retained() {
        for replacement in [false, true] {
            let (root, source, target) = fixture();
            std::fs::write(&source, b"source").unwrap();
            std::fs::write(&target, b"target").unwrap();
            assert!(
                copy_with_hook(&source, &target, true, |_, _| {
                    if replacement {
                        std::fs::rename(&source, root.join("old-source"))?;
                    }
                    std::fs::write(&source, b"external changes")?;
                    Ok(())
                })
                .is_err()
            );
            assert_eq!(std::fs::read(&source).unwrap(), b"external changes");
            assert_eq!(std::fs::read(&target).unwrap(), b"target");
            cleanup(&root);
        }
    }
}
