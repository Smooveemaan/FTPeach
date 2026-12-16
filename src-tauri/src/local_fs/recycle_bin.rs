//! Recycle Bin / Trash delete — `fs_delete` (in commands/fs.rs) dispatches
//! here instead of fs_delete.rs's permanent removal. Still runs every target
//! through the same filesystem_safety::validated_delete_target guard as a
//! permanent delete; only the final removal mechanism (`IFileOperation` on
//! Windows, the `trash` crate elsewhere, vs remove_file/remove_dir) differs.
//! Where no bin takes the item, nothing is deleted and `NoRecycleBin` lets
//! the interface offer a permanent delete instead.

use crate::ipc::{CommandError, CommandResult, ErrorCode};
use crate::local_fs::filesystem_safety::{
    ensure_path_no_reparse_points_now, validated_delete_target,
};
use std::path::{Path, PathBuf};

pub(crate) async fn fs_move_to_recycle_bin(local_path: String) -> CommandResult<()> {
    match validated_delete_target(Path::new(&local_path)).await {
        Ok(Some((target, _))) => move_to_bin(target).await,
        Ok(None) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub(crate) async fn fs_move_batch_to_recycle_bin(
    local_paths: Vec<String>,
) -> Vec<CommandResult<()>> {
    let mut results: Vec<CommandResult<()>> = (0..local_paths.len()).map(|_| Ok(())).collect();
    let mut candidates = Vec::with_capacity(local_paths.len());
    for (idx, local_path) in local_paths.iter().enumerate() {
        match validated_delete_target(Path::new(local_path)).await {
            Ok(Some((target, _))) => candidates.push((idx, target)),
            Ok(None) => {}
            Err(error) => results[idx] = Err(error.into()),
        }
    }
    if candidates.is_empty() {
        return results;
    }
    move_batch_to_bin(candidates, &mut results).await;
    results
}

#[cfg(windows)]
async fn move_to_bin(target: PathBuf) -> CommandResult<()> {
    windows_bin::move_to_bin(target).await
}

#[cfg(windows)]
async fn move_batch_to_bin(candidates: Vec<(usize, PathBuf)>, results: &mut [CommandResult<()>]) {
    windows_bin::move_batch_to_bin(candidates, results).await
}

#[cfg(windows)]
mod windows_bin {
    use super::*;
    use std::cell::Cell;
    use std::os::windows::ffi::OsStrExt;
    use tokio::sync::oneshot;
    use windows::Win32::Foundation::{
        E_ABORT, E_ACCESSDENIED, ERROR_CANCELLED, ERROR_FILE_NOT_FOUND, ERROR_FILENAME_EXCED_RANGE,
        ERROR_LOCK_VIOLATION, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION,
    };
    use windows::Win32::Storage::FileSystem::{
        GetDriveTypeW, GetShortPathNameW, GetVolumePathNameW,
    };
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoCreateInstance,
        CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Shell::{
        COPYENGINE_E_ACCESS_DENIED_DEST, COPYENGINE_E_ACCESS_DENIED_SRC,
        COPYENGINE_E_ACCESSDENIED_READONLY, COPYENGINE_E_CANCELLED, COPYENGINE_E_DISK_FULL,
        COPYENGINE_E_DISK_FULL_CLEAN, COPYENGINE_E_FILE_TOO_LARGE, COPYENGINE_E_PATH_NOT_FOUND_SRC,
        COPYENGINE_E_PATH_TOO_DEEP_DEST, COPYENGINE_E_PATH_TOO_DEEP_SRC,
        COPYENGINE_E_RECYCLE_BIN_NOT_FOUND, COPYENGINE_E_RECYCLE_FORCE_NUKE,
        COPYENGINE_E_RECYCLE_PATH_TOO_LONG, COPYENGINE_E_RECYCLE_SIZE_TOO_BIG,
        COPYENGINE_E_RECYCLE_UNKNOWN_ERROR, COPYENGINE_E_REQUIRES_ELEVATION,
        COPYENGINE_E_SHARING_VIOLATION_DEST, COPYENGINE_E_SHARING_VIOLATION_SRC,
        COPYENGINE_E_USER_CANCELLED, COPYENGINE_S_USER_IGNORED, FOF_ALLOWUNDO, FOF_NO_UI,
        FOFX_RECYCLEONDELETE, FileOperation, IFileOperation, IFileOperationProgressSink,
        IFileOperationProgressSink_Impl, IShellItem, SHCreateItemFromParsingName,
        TSF_DELETE_RECYCLE_IF_POSSIBLE,
    };
    use windows::core::{ComObject, HRESULT, PCWSTR, Ref, implement};

    const NO_RECYCLE_BIN_MESSAGE: &str = "This location has no Recycle Bin; nothing was deleted";

    struct ComGuard;

    impl Drop for ComGuard {
        fn drop(&mut self) {
            // SAFETY: Matches the successful `CoInitializeEx` on this thread, and
            // is dropped only after every COM interface created in this scope.
            unsafe { CoUninitialize() };
        }
    }

    /// Enforces recycle-only deletion and captures the first per-item failure
    /// `HRESULT` from `IFileOperation`.
    ///
    /// With `FOF_NO_UI`, `PerformOperations` can still return `S_OK` when the
    /// shell skips a locked or unrecyclable item, and without `PreDeleteItem`
    /// guarding `TSF_DELETE_RECYCLE_IF_POSSIBLE`, Windows can silently fall
    /// back to permanent deletion when the drive's Recycle Bin is disabled.
    /// `Agile = false` keeps the sink STA-affine for its `!Sync` cells.
    #[implement(IFileOperationProgressSink, Agile = false)]
    pub(super) struct DeleteProgressSink {
        pub(super) first_failure: Cell<Option<HRESULT>>,
        pub(super) completed: Cell<bool>,
        #[cfg(test)]
        pub(super) recycled_item: std::cell::RefCell<Option<IShellItem>>,
    }

    impl DeleteProgressSink {
        pub(super) fn new() -> Self {
            Self {
                first_failure: Cell::new(None),
                completed: Cell::new(false),
                #[cfg(test)]
                recycled_item: std::cell::RefCell::new(None),
            }
        }

        fn record_failure(&self, hr: HRESULT) {
            if self.first_failure.get().is_none() {
                self.first_failure.set(Some(hr));
            }
        }
    }

    #[allow(non_snake_case)]
    impl IFileOperationProgressSink_Impl for DeleteProgressSink_Impl {
        fn StartOperations(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn FinishOperations(&self, _hrresult: HRESULT) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreRenameItem(
            &self,
            _dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostRenameItem(
            &self,
            _dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
            _hrrename: HRESULT,
            _psinewlycreated: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreMoveItem(
            &self,
            _dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
            _psidestinationfolder: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostMoveItem(
            &self,
            _dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
            _psidestinationfolder: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
            _hrmove: HRESULT,
            _psinewlycreated: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreCopyItem(
            &self,
            _dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
            _psidestinationfolder: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostCopyItem(
            &self,
            _dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
            _psidestinationfolder: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
            _hrcopy: HRESULT,
            _psinewlycreated: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreDeleteItem(
            &self,
            dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            if (dwflags & (TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32)) == 0 {
                self.record_failure(COPYENGINE_E_RECYCLE_FORCE_NUKE);
                return Err(COPYENGINE_E_RECYCLE_FORCE_NUKE.into());
            }
            Ok(())
        }
        fn PostDeleteItem(
            &self,
            _dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
            hrdelete: HRESULT,
            psinewlycreated: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            if hrdelete.is_err() || hrdelete == COPYENGINE_S_USER_IGNORED {
                self.record_failure(hrdelete);
            } else {
                self.completed.set(true);
            }
            #[cfg(test)]
            if hrdelete.is_ok()
                && hrdelete != COPYENGINE_S_USER_IGNORED
                && self.recycled_item.borrow().is_none()
                && let Some(item) = psinewlycreated.as_ref()
            {
                *self.recycled_item.borrow_mut() = Some(item.clone());
            }
            #[cfg(not(test))]
            if hrdelete.is_ok()
                && hrdelete != COPYENGINE_S_USER_IGNORED
                && psinewlycreated.is_none()
            {
                log::warn!("Windows IFileOperation completed delete without a Recycle Bin item");
            }
            Ok(())
        }
        fn PreNewItem(
            &self,
            _dwflags: u32,
            _psidestinationfolder: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostNewItem(
            &self,
            _dwflags: u32,
            _psidestinationfolder: Ref<'_, IShellItem>,
            _psznewname: &PCWSTR,
            _psztemplatename: &PCWSTR,
            _dwfileattributes: u32,
            _hrnew: HRESULT,
            _psinewitem: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn UpdateProgress(&self, _iworktotal: u32, _iworksofar: u32) -> windows::core::Result<()> {
            Ok(())
        }
        fn ResetTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn PauseTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn ResumeTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
    }

    /// Runs `IFileOperation` on a dedicated STA thread so COM apartment mode
    /// cannot collide with an MTA-initialized worker from Tokio's blocking pool.
    pub(super) async fn move_to_bin(target: PathBuf) -> CommandResult<()> {
        move_to_bin_on_sta_thread(target, false).await
    }

    pub(super) async fn move_to_bin_on_sta_thread(
        target: PathBuf,
        purge_recycled_copy: bool,
    ) -> CommandResult<()> {
        let mut results = vec![Ok(())];
        move_batch_on_sta_thread(vec![(0, target)], &mut results, purge_recycled_copy).await;
        results.pop().unwrap_or(Ok(()))
    }

    pub(super) async fn move_batch_to_bin(
        candidates: Vec<(usize, PathBuf)>,
        results: &mut [CommandResult<()>],
    ) {
        move_batch_on_sta_thread(candidates, results, false).await;
    }

    pub(super) async fn move_batch_on_sta_thread(
        candidates: Vec<(usize, PathBuf)>,
        results: &mut [CommandResult<()>],
        purge_recycled_copy: bool,
    ) {
        let (tx, rx) = oneshot::channel();
        let fallback_indices: Vec<usize> = candidates.iter().map(|(idx, _)| *idx).collect();
        let spawned = std::thread::Builder::new()
            .name("ftpeach-recycle-bin".into())
            .spawn(move || {
                let _ = tx.send(move_batch_to_bin_sync(candidates, purge_recycled_copy));
            });
        if let Err(error) = spawned {
            let err = CommandError::new(
                ErrorCode::Internal,
                format!("Could not start Windows Recycle Bin thread: {error}"),
            );
            for idx in fallback_indices {
                results[idx] = Err(err.clone());
            }
            return;
        }
        match rx.await {
            Ok(outcomes) => {
                for (idx, outcome) in outcomes {
                    results[idx] = outcome;
                }
            }
            Err(_) => {
                let err = CommandError::new(
                    ErrorCode::Internal,
                    "Windows Recycle Bin operation terminated unexpectedly",
                );
                for idx in fallback_indices {
                    results[idx] = Err(err.clone());
                }
            }
        }
    }

    fn move_batch_to_bin_sync(
        candidates: Vec<(usize, PathBuf)>,
        purge_recycled_copy: bool,
    ) -> Vec<(usize, CommandResult<()>)> {
        let mut outcomes = Vec::with_capacity(candidates.len());
        let mut queued = Vec::with_capacity(candidates.len());
        for (idx, target) in candidates {
            if let Err(error) = ensure_path_no_reparse_points_now(&target) {
                outcomes.push((idx, Err(CommandError::from(error))));
                continue;
            }
            let raw_wide = encode_wide_nul(&target);
            if !has_recycle_bin(&raw_wide) {
                outcomes.push((
                    idx,
                    Err(CommandError::new(
                        ErrorCode::NoRecycleBin,
                        NO_RECYCLE_BIN_MESSAGE,
                    )),
                ));
                continue;
            }
            queued.push((idx, raw_wide));
        }
        if queued.is_empty() {
            return outcomes;
        }
        // SAFETY: Dedicated thread with no prior COM apartment; `_com` calls
        // `CoUninitialize` only after `recycle_batch_with_file_operation` returns
        // and drops all COM interfaces.
        if let Err(error) =
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }.ok()
        {
            let err = classify_hresult(error.code());
            for (idx, _) in queued {
                outcomes.push((idx, Err(err.clone())));
            }
            return outcomes;
        }
        let _com = ComGuard;
        recycle_batch_with_file_operation(&queued, purge_recycled_copy, &mut outcomes);
        outcomes
    }

    fn recycle_batch_with_file_operation(
        queued: &[(usize, Vec<u16>)],
        purge_recycled_copy: bool,
        outcomes: &mut Vec<(usize, CommandResult<()>)>,
    ) {
        // SAFETY: COM STA is active for the lifetime of this function.
        let operation: IFileOperation =
            match unsafe { CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER) } {
                Ok(op) => op,
                Err(error) => {
                    let err = classify_hresult(error.code());
                    for (idx, _) in queued {
                        outcomes.push((*idx, Err(err.clone())));
                    }
                    return;
                }
            };
        // `FOF_NO_UI` suppresses every dialog; `FOF_WANTNUKEWARNING` is omitted
        // because it partially overrides `FOF_NOCONFIRMATION` and can show an
        // unowned modal dialog. `FOFX_EARLYFAILURE` is intentionally omitted so
        // one locked item does not abort the rest of the batch. `PreDeleteItem`
        // enforces recycle-only deletion by refusing any item lacking
        // `TSF_DELETE_RECYCLE_IF_POSSIBLE`.
        if let Err(error) =
            unsafe { operation.SetOperationFlags(FOFX_RECYCLEONDELETE | FOF_ALLOWUNDO | FOF_NO_UI) }
        {
            let err = classify_hresult(error.code());
            for (idx, _) in queued {
                outcomes.push((*idx, Err(err.clone())));
            }
            return;
        }

        let mut submitted: Vec<(usize, ComObject<DeleteProgressSink>)> =
            Vec::with_capacity(queued.len());
        for (idx, raw_wide) in queued {
            let item = match create_shell_item(raw_wide) {
                Ok(item) => item,
                Err(error) => {
                    outcomes.push((*idx, Err(classify_hresult(error.code()))));
                    continue;
                }
            };
            let sink = ComObject::new(DeleteProgressSink::new());
            let sink_interface: IFileOperationProgressSink = sink.to_interface();
            // SAFETY: `item` and `sink_interface` are valid STA COM objects.
            if let Err(error) = unsafe { operation.DeleteItem(&item, Some(&sink_interface)) } {
                outcomes.push((*idx, Err(classify_hresult(error.code()))));
                continue;
            }
            submitted.push((*idx, sink));
        }

        if submitted.is_empty() {
            return;
        }

        let perform_hr = match unsafe { operation.PerformOperations() } {
            Ok(()) => HRESULT(0),
            Err(error) => error.code(),
        };
        let aborted = unsafe { operation.GetAnyOperationsAborted() }.map(|flag| flag.as_bool());

        for (idx, sink) in submitted {
            let item_failure = sink.first_failure.get();
            let outcome = if item_failure.is_some() {
                classify_file_operation_outcome(
                    item_failure,
                    perform_hr,
                    aborted.as_ref().copied().unwrap_or(false),
                )
            } else if sink.completed.get() {
                Ok(())
            } else {
                let base = classify_file_operation_outcome(
                    None,
                    perform_hr,
                    aborted.as_ref().copied().unwrap_or(false),
                );
                match (base, &aborted) {
                    (Err(err), _) => Err(err),
                    (Ok(()), Err(error)) => Err(classify_hresult(error.code())),
                    (Ok(()), Ok(_)) => Ok(()),
                }
            };

            #[cfg(test)]
            if purge_recycled_copy && outcome.is_ok() {
                let recycled = sink.recycled_item.borrow_mut().take().expect(
                    "item should land in the Recycle Bin rather than be permanently deleted",
                );
                purge_test_item_from_bin(&recycled);
            }
            #[cfg(not(test))]
            let _ = purge_recycled_copy;

            outcomes.push((idx, outcome));
        }
    }

    #[cfg(test)]
    fn purge_test_item_from_bin(recycled: &IShellItem) {
        let purge: IFileOperation =
            unsafe { CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER) }
                .expect("create purge IFileOperation");
        unsafe { purge.SetOperationFlags(FOF_NO_UI) }.expect("set purge flags");
        unsafe { purge.DeleteItem(recycled, None) }.expect("queue recycled test item purge");
        unsafe { purge.PerformOperations() }.expect("purge recycled test item");
    }

    fn short_path_wide(raw_wide: &[u16]) -> Option<Vec<u16>> {
        // SAFETY: `raw_wide` is NUL-terminated; passing `None` queries the
        // required buffer length in UTF-16 code units (including NUL).
        let needed = unsafe { GetShortPathNameW(PCWSTR::from_raw(raw_wide.as_ptr()), None) };
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u16; needed as usize];
        // SAFETY: `buf` has space for `needed` UTF-16 units.
        let written =
            unsafe { GetShortPathNameW(PCWSTR::from_raw(raw_wide.as_ptr()), Some(&mut buf)) };
        if written == 0 || written >= needed {
            return None;
        }
        buf.truncate(written as usize + 1);
        Some(strip_verbatim_wide(&buf))
    }

    fn create_shell_item(raw_wide: &[u16]) -> windows::core::Result<IShellItem> {
        let ordinary = strip_verbatim_wide(raw_wide);
        // SAFETY: `ordinary` is a NUL-terminated UTF-16 path.
        match unsafe { SHCreateItemFromParsingName(PCWSTR::from_raw(ordinary.as_ptr()), None) } {
            Ok(item) => Ok(item),
            Err(error) => {
                // On hosts without `LongPathsEnabled`, a >MAX_PATH ordinary
                // path fails; an 8.3 short path (when enabled on the volume)
                // still resolves cleanly to the same item.
                if let Some(short) = short_path_wide(raw_wide)
                    && short != ordinary
                    && let Ok(item) = unsafe {
                        SHCreateItemFromParsingName(PCWSTR::from_raw(short.as_ptr()), None)
                    }
                {
                    return Ok(item);
                }
                Err(error)
            }
        }
    }

    pub(super) fn classify_file_operation_outcome(
        item_hr: Option<HRESULT>,
        perform_hr: HRESULT,
        aborted: bool,
    ) -> CommandResult<()> {
        if let Some(hr) = item_hr.filter(|hr| hr.is_err() || *hr == COPYENGINE_S_USER_IGNORED) {
            return Err(classify_hresult(hr));
        }
        if perform_hr.is_err() || perform_hr == COPYENGINE_S_USER_IGNORED {
            return Err(classify_hresult(perform_hr));
        }
        if aborted {
            return Err(CommandError::new(
                ErrorCode::Cancelled,
                "Recycle Bin operation was cancelled",
            ));
        }
        Ok(())
    }

    pub(super) fn classify_hresult(hr: HRESULT) -> CommandError {
        const HR_CANCELLED: HRESULT = HRESULT::from_win32(ERROR_CANCELLED.0);
        const HR_SHARING_VIOLATION: HRESULT = HRESULT::from_win32(ERROR_SHARING_VIOLATION.0);
        const HR_LOCK_VIOLATION: HRESULT = HRESULT::from_win32(ERROR_LOCK_VIOLATION.0);
        const HR_FILE_NOT_FOUND: HRESULT = HRESULT::from_win32(ERROR_FILE_NOT_FOUND.0);
        const HR_PATH_NOT_FOUND: HRESULT = HRESULT::from_win32(ERROR_PATH_NOT_FOUND.0);
        const HR_FILENAME_EXCED_RANGE: HRESULT = HRESULT::from_win32(ERROR_FILENAME_EXCED_RANGE.0);

        match hr {
            COPYENGINE_E_RECYCLE_BIN_NOT_FOUND
            | COPYENGINE_E_RECYCLE_FORCE_NUKE
            | COPYENGINE_E_RECYCLE_SIZE_TOO_BIG
            | COPYENGINE_E_RECYCLE_PATH_TOO_LONG
            | COPYENGINE_E_RECYCLE_UNKNOWN_ERROR
            | COPYENGINE_E_FILE_TOO_LARGE
            | COPYENGINE_E_PATH_TOO_DEEP_SRC
            | COPYENGINE_E_PATH_TOO_DEEP_DEST
            | HR_FILENAME_EXCED_RANGE => {
                CommandError::new(ErrorCode::NoRecycleBin, NO_RECYCLE_BIN_MESSAGE)
            }
            COPYENGINE_E_USER_CANCELLED
            | COPYENGINE_E_CANCELLED
            | COPYENGINE_S_USER_IGNORED
            | E_ABORT
            | HR_CANCELLED => {
                CommandError::new(ErrorCode::Cancelled, "Recycle Bin operation was cancelled")
            }
            COPYENGINE_E_SHARING_VIOLATION_SRC
            | COPYENGINE_E_SHARING_VIOLATION_DEST
            | HR_SHARING_VIOLATION
            | HR_LOCK_VIOLATION => CommandError::new(
                ErrorCode::FileInUse,
                "The item is in use by another program",
            ),
            COPYENGINE_E_ACCESS_DENIED_SRC
            | COPYENGINE_E_ACCESS_DENIED_DEST
            | COPYENGINE_E_ACCESSDENIED_READONLY
            | COPYENGINE_E_REQUIRES_ELEVATION
            | E_ACCESSDENIED => CommandError::new(
                ErrorCode::PermissionDenied,
                "Access denied while moving the item to the Recycle Bin",
            ),
            COPYENGINE_E_PATH_NOT_FOUND_SRC | HR_FILE_NOT_FOUND | HR_PATH_NOT_FOUND => {
                CommandError::new(ErrorCode::NotFound, "The item could not be found")
            }
            COPYENGINE_E_DISK_FULL | COPYENGINE_E_DISK_FULL_CLEAN => {
                CommandError::new(ErrorCode::StorageFull, "Not enough space on disk")
            }
            other => CommandError::new(
                ErrorCode::Internal,
                format!(
                    "Windows Recycle Bin operation failed ({:#010x})",
                    other.0 as u32
                ),
            ),
        }
    }

    pub(super) fn encode_wide_nul(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain([0]).collect()
    }

    pub(super) fn strip_verbatim_wide(path: &[u16]) -> Vec<u16> {
        const VERBATIM: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
        const UNC: [u16; 4] = [b'U' as u16, b'N' as u16, b'C' as u16, b'\\' as u16];
        if path.starts_with(&VERBATIM) {
            if path.get(4..8) == Some(&UNC) {
                let mut stripped = Vec::with_capacity(path.len().saturating_sub(6));
                stripped.extend_from_slice(&[b'\\' as u16, b'\\' as u16]);
                stripped.extend_from_slice(&path[8..]);
                return stripped;
            }
            if path.get(5) == Some(&(b':' as u16)) {
                return path[4..].to_vec();
            }
        }
        path.to_vec()
    }

    /// Windows keeps a Recycle Bin on fixed drives only. On a share or a removable
    /// drive the shell has no Recycle Bin, so such a delete is refused before
    /// invoking `IFileOperation`. `path` is NUL-terminated (and may carry `\\?\`
    /// so paths over `MAX_PATH` resolve their volume root cleanly).
    pub(super) fn has_recycle_bin(path: &[u16]) -> bool {
        const DRIVE_FIXED: u32 = 3;
        let mut root = vec![0u16; path.len().saturating_add(1).max(260)];
        // SAFETY: `path` is NUL-terminated and `root` is a writable buffer of
        // the length passed.
        if unsafe { GetVolumePathNameW(PCWSTR::from_raw(path.as_ptr()), &mut root) }.is_err() {
            return false;
        }
        let nul = root
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(root.len());
        let mut normalized = strip_verbatim_wide(&root[..nul]);
        normalized.push(0);
        // SAFETY: `normalized` is NUL-terminated and remains alive for the call.
        unsafe { GetDriveTypeW(PCWSTR::from_raw(normalized.as_ptr())) == DRIVE_FIXED }
    }
}

#[cfg(not(windows))]
async fn move_to_bin(target: PathBuf) -> CommandResult<()> {
    let mut results = vec![Ok(())];
    move_batch_to_bin(vec![(0, target)], &mut results).await;
    results.pop().unwrap_or(Ok(()))
}

#[cfg(not(windows))]
async fn move_batch_to_bin(candidates: Vec<(usize, PathBuf)>, results: &mut [CommandResult<()>]) {
    let fallback_indices: Vec<usize> = candidates.iter().map(|(idx, _)| *idx).collect();
    let task = tokio::task::spawn_blocking(move || {
        let no_bin = || {
            CommandError::new(
                ErrorCode::NoRecycleBin,
                "This location has no Recycle Bin; nothing was deleted",
            )
        };
        let mut outcomes: Vec<(usize, CommandResult<()>)> = Vec::with_capacity(candidates.len());
        let mut queued: Vec<(usize, PathBuf)> = Vec::with_capacity(candidates.len());
        for (idx, target) in candidates {
            if let Err(error) = ensure_path_no_reparse_points_now(&target) {
                outcomes.push((idx, Err(CommandError::from(error))));
                continue;
            }
            #[cfg(target_os = "linux")]
            if crate::app_config::is_flatpak() {
                queued.push((idx, target));
                continue;
            }
            if !has_trash(&target) {
                outcomes.push((idx, Err(no_bin())));
                continue;
            }
            queued.push((idx, target));
        }
        if queued.is_empty() {
            return outcomes;
        }
        #[cfg(target_os = "linux")]
        if crate::app_config::is_flatpak() {
            let session = zbus::blocking::Connection::session().ok();
            for (idx, target) in queued {
                let item_result =
                    flatpak_trash_file(&target, session.as_ref()).map_err(|item_err| {
                        log::warn!(
                            "could not move {} to the host Trash via portal: {item_err:#}",
                            target.display()
                        );
                        classify_flatpak_trash_error(&item_err)
                    });
                outcomes.push((idx, item_result));
            }
            return outcomes;
        }
        // The crate never deletes for good: a failure leaves the item where it
        // was. On macOS it goes through Finder, which keeps Put Back.
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut context = trash::TrashContext::default();
        let paths: Vec<&Path> = queued.iter().map(|(_, p)| p.as_path()).collect();
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut outcome = context.delete_all(&paths);
        #[cfg(target_os = "macos")]
        if let Err(error) = &outcome {
            // Most often Finder access denied: the bin without Put Back then.
            log::info!("Finder could not move items to the Trash: {error}");
            trash::macos::TrashContextExtMacos::set_delete_method(
                &mut context,
                trash::macos::DeleteMethod::NsFileManager,
            );
            outcome = context.delete_all(&paths);
        }
        match outcome {
            Ok(()) => {
                for (idx, _) in queued {
                    outcomes.push((idx, Ok(())));
                }
            }
            Err(error) => {
                log::warn!("batch move to Trash failed ({error}); retrying per item");
                for (idx, target) in queued {
                    if matches!(
                        std::fs::symlink_metadata(&target),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound
                    ) {
                        outcomes.push((idx, Ok(())));
                        continue;
                    }
                    let item_result = context.delete(&target).map_err(|item_err| {
                        log::warn!(
                            "could not move {} to the Trash: {item_err}",
                            target.display()
                        );
                        classify_unix_trash_error(&item_err)
                    });
                    outcomes.push((idx, item_result));
                }
            }
        }
        outcomes
    })
    .await;

    match task {
        Ok(outcomes) => {
            for (idx, outcome) in outcomes {
                results[idx] = outcome;
            }
        }
        Err(error) => {
            let err = CommandError::from_anyhow(&anyhow::anyhow!("Trash task failed: {error}"));
            for idx in fallback_indices {
                results[idx] = Err(err.clone());
            }
        }
    }
}

/// Whether the item's own volume has a Trash. Without one the `trash` crate
/// on Linux moves the item to the home Trash, which across volumes copies it
/// whole and deletes the original; that is refused, as with no Trash at all,
/// so the interface warns that a delete would be for good. The per-volume
/// folder and the two folders the crate writes to are made and checked here:
/// a permission failure there would otherwise trigger the same home fallback.
#[cfg(all(unix, not(target_os = "macos")))]
fn has_trash(target: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let device = |path: &Path| {
        path.ancestors()
            .find_map(|path| std::fs::symlink_metadata(path).ok())
            .map(|metadata| metadata.dev())
    };
    let Some(volume) = device(target) else {
        return false;
    };
    if dirs::data_dir().and_then(|dir| device(&dir.join("Trash"))) == Some(volume) {
        return true;
    }
    let mut top = target;
    while let Some(parent) = top.parent().filter(|parent| device(parent) == Some(volume)) {
        top = parent;
    }
    prepare_volume_trash(top, volume).is_some()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn prepare_volume_trash(top: &Path, volume: u64) -> Option<PathBuf> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    let shared_root = top.join(".Trash");
    let shared_root_is_valid = std::fs::symlink_metadata(&shared_root).is_ok_and(|metadata| {
        metadata.file_type().is_dir()
            && metadata.dev() == volume
            && metadata.permissions().mode() & 0o1000 != 0
    });
    let shared = shared_root.join(uid.to_string());
    if shared_root_is_valid && shared.is_dir() {
        return prepare_trash_directory(&shared, volume).then_some(shared);
    }
    let trash = top.join(format!(".Trash-{uid}"));
    if let Err(error) = std::fs::create_dir(&trash)
        && error.kind() != std::io::ErrorKind::AlreadyExists
    {
        return None;
    }
    prepare_trash_directory(&trash, volume).then_some(trash)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn prepare_trash_directory(trash: &Path, volume: u64) -> bool {
    usable_trash_directory(trash, volume)
        && ["files", "info"].iter().all(|name| {
            let directory = trash.join(name);
            if let Err(error) = std::fs::create_dir(&directory)
                && error.kind() != std::io::ErrorKind::AlreadyExists
            {
                return false;
            }
            usable_trash_directory(&directory, volume)
        })
}

#[cfg(all(unix, not(target_os = "macos")))]
fn usable_trash_directory(path: &Path, volume: u64) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.file_type().is_dir()
        || metadata.dev() != volume
        || metadata.permissions().mode() & 0o222 == 0
        || metadata.permissions().mode() & 0o111 == 0
    {
        return false;
    }
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `path` is NUL-terminated and remains alive for the call.
    unsafe { libc::access(path.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
}

/// Moves `target` to the host Trash through `org.freedesktop.portal.Trash`,
/// falling back to the host's FreeDesktop Trash 1.0 directory on the same
/// volume (`$HOME/.local/share/Trash` or `<mount>/.Trash-$uid`) when the
/// portal refuses (e.g. KDE Plasma without gvfs, or read-only `0444` files).
#[cfg(target_os = "linux")]
fn flatpak_trash_file(
    target: &Path,
    session: Option<&zbus::blocking::Connection>,
) -> anyhow::Result<()> {
    match flatpak_portal_trash_file(target, session) {
        Ok(()) => Ok(()),
        Err(portal_err) => {
            log::debug!(
                "org.freedesktop.portal.Trash failed for {} ({portal_err}); trying host Trash",
                target.display()
            );
            move_to_host_trash(target).map_err(|home_err| {
                home_err.context(format!("{portal_err}; host Trash fallback failed"))
            })
        }
    }
}

#[cfg(target_os = "linux")]
fn flatpak_portal_trash_file(
    target: &Path,
    session: Option<&zbus::blocking::Connection>,
) -> anyhow::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;

    // xdg-desktop-portal rejects O_PATH descriptors and requires O_RDWR on
    // regular files to prove write access; directories open O_RDONLY.
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(target)
    {
        Ok(file) => file,
        Err(_) => std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(target)?,
    };
    let owned;
    let connection = match session {
        Some(connection) => connection,
        None => {
            owned = zbus::blocking::Connection::session()?;
            &owned
        }
    };
    let reply = connection.call_method(
        Some("org.freedesktop.portal.Desktop"),
        "/org/freedesktop/portal/desktop",
        Some("org.freedesktop.portal.Trash"),
        "TrashFile",
        &(zbus::zvariant::Fd::from(&file),),
    )?;
    let status: u32 = reply.body().deserialize()?;
    interpret_portal_trash_status(status)
}

/// Same-volume atomic move into the host's FreeDesktop Trash 1.0 directory
/// (`$HOME/.local/share/Trash` on the home volume, or `.Trash-$uid`/`.Trash/$uid`
/// on external volumes). Never copies across volumes and never overwrites an
/// orphaned entry already sitting in `Trash/files/`.
#[cfg(target_os = "linux")]
fn move_to_host_trash(target: &Path) -> anyhow::Result<()> {
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    move_to_host_trash_with_home(target, home.as_deref())
}

#[cfg(target_os = "linux")]
fn move_to_host_trash_with_home(target: &Path, home: Option<&Path>) -> anyhow::Result<()> {
    use std::io::Write;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    let target_meta = std::fs::symlink_metadata(target)?;
    let volume = target_meta.dev();
    let (trash_root, recorded_path) = resolve_host_trash_root(target, volume, home)?;
    let base_name = target
        .file_name()
        .ok_or_else(|| anyhow::anyhow!("target has no file name"))?
        .to_string_lossy();
    let info_dir = trash_root.join("info");
    let files_dir = trash_root.join("files");
    let timestamp = jiff::ZonedDateTime::now()
        .strftime("%Y-%m-%dT%H:%M:%S")
        .to_string();
    let info_body = format_trash_info(recorded_path.as_os_str().as_bytes(), &timestamp);

    for suffix in 0..1000u32 {
        let candidate = if suffix == 0 {
            base_name.to_string()
        } else {
            format!("{base_name}.{suffix}")
        };
        let info_path = info_dir.join(format!("{candidate}.trashinfo"));
        let dest_path = files_dir.join(&candidate);
        let mut info_file = match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&info_path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        };
        if let Err(error) = info_file
            .write_all(info_body.as_bytes())
            .and_then(|()| info_file.sync_all())
        {
            let _ = std::fs::remove_file(&info_path);
            return Err(error.into());
        }
        drop(info_file);
        match super::unix_file::rename_no_replace(target, &dest_path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let _ = std::fs::remove_file(&info_path);
                continue;
            }
            Err(error) => {
                let _ = std::fs::remove_file(&info_path);
                return Err(error.into());
            }
        }
    }
    anyhow::bail!("could not allocate a unique Trash entry name")
}

#[cfg(target_os = "linux")]
fn resolve_host_trash_root(
    target: &Path,
    volume: u64,
    home: Option<&Path>,
) -> anyhow::Result<(PathBuf, PathBuf)> {
    use std::os::unix::fs::MetadataExt;
    if let Some(home) = home {
        let home_trash = home.join(".local").join("share").join("Trash");
        if std::fs::create_dir_all(&home_trash).is_ok()
            && prepare_trash_directory(&home_trash, volume)
        {
            return Ok((home_trash, target.to_path_buf()));
        }
    }
    let device = |path: &Path| {
        path.ancestors()
            .find_map(|path| std::fs::symlink_metadata(path).ok())
            .map(|metadata| metadata.dev())
    };
    let mut top = target;
    while let Some(parent) = top.parent().filter(|parent| device(parent) == Some(volume)) {
        top = parent;
    }
    let volume_trash = prepare_volume_trash(top, volume)
        .ok_or_else(|| anyhow::anyhow!("no writable Trash directory on target volume"))?;
    let relative = target.strip_prefix(top).unwrap_or(target).to_path_buf();
    Ok((volume_trash, relative))
}

#[cfg(any(unix, test))]
fn no_recycle_bin() -> CommandError {
    CommandError::new(
        ErrorCode::NoRecycleBin,
        "This location has no Recycle Bin; nothing was deleted",
    )
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn classify_trash_io_error(error: &std::io::Error) -> CommandError {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => {
            CommandError::new(ErrorCode::PermissionDenied, "Permission denied")
        }
        std::io::ErrorKind::StorageFull => {
            CommandError::new(ErrorCode::StorageFull, "Not enough space on disk")
        }
        std::io::ErrorKind::NotFound => {
            CommandError::new(ErrorCode::NotFound, "The item could not be found")
        }
        _ => no_recycle_bin(),
    }
}

#[cfg(unix)]
fn classify_unix_trash_error(error: &trash::Error) -> CommandError {
    match error {
        #[cfg(all(unix, not(target_os = "macos")))]
        trash::Error::FileSystem { source, .. } => classify_trash_io_error(source),
        #[cfg(all(unix, not(target_os = "macos")))]
        trash::Error::Os { code, .. } => {
            classify_trash_io_error(&std::io::Error::from_raw_os_error(*code))
        }
        trash::Error::CouldNotAccess { .. } => {
            CommandError::new(ErrorCode::PermissionDenied, "Permission denied")
        }
        _ => no_recycle_bin(),
    }
}

#[cfg(any(target_os = "linux", test))]
fn classify_flatpak_trash_error(error: &anyhow::Error) -> CommandError {
    if let Some(io_err) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<std::io::Error>())
    {
        return classify_trash_io_error(io_err);
    }
    no_recycle_bin()
}

#[cfg(any(target_os = "linux", test))]
fn format_trash_info(path_bytes: &[u8], deletion_date: &str) -> String {
    const TRASH_ENCODE_SET: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
        .add(b' ')
        .add(b'%')
        .add(b'#')
        .add(b'?');
    let encoded = percent_encoding::percent_encode(path_bytes, TRASH_ENCODE_SET);
    format!("[Trash Info]\nPath={encoded}\nDeletionDate={deletion_date}\n")
}

#[cfg(any(target_os = "linux", test))]
fn interpret_portal_trash_status(status: u32) -> anyhow::Result<()> {
    // org.freedesktop.portal.Trash returns 1 on success and 0 on failure.
    if status == 1 {
        Ok(())
    } else {
        anyhow::bail!("org.freedesktop.portal.Trash refused the file (status {status})")
    }
}

/// Whether the item's volume has a Trash (a share or a disk image may have
/// none); Finder would otherwise offer to delete it for good on its own.
#[cfg(target_os = "macos")]
fn has_trash(target: &Path) -> bool {
    use objc2_foundation::{
        NSFileManager, NSSearchPathDirectory, NSSearchPathDomainMask, NSString, NSURL,
    };
    let Some(path) = target.to_str() else {
        return false;
    };
    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
    NSFileManager::defaultManager()
        .URLForDirectory_inDomain_appropriateForURL_create_error(
            NSSearchPathDirectory::TrashDirectory,
            NSSearchPathDomainMask::UserDomainMask,
            Some(&url),
            true,
        )
        .is_ok()
}

/// Asks at startup, once (macOS remembers the answer), for the right to have
/// Finder delete items, so a trashed item keeps Finder's Put Back. Denied,
/// "To the Trash" still works, without Put Back. Runs on its own thread: the
/// call waits for the answer to the system prompt.
#[cfg(target_os = "macos")]
pub(crate) fn ask_for_finder_access() {
    use std::ffi::c_void;
    #[repr(C)]
    struct AEDesc {
        descriptor_type: u32,
        data_handle: *mut c_void,
    }
    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn AECreateDesc(
            type_code: u32,
            data: *const c_void,
            size: isize,
            result: *mut AEDesc,
        ) -> i16;
        fn AEDeterminePermissionToAutomateTarget(
            target: *const AEDesc,
            event_class: u32,
            event_id: u32,
            ask_user_if_needed: u8,
        ) -> i32;
        fn AEDisposeDesc(desc: *mut AEDesc) -> i16;
    }
    const TYPE_APPLICATION_BUNDLE_ID: u32 = u32::from_be_bytes(*b"bund");
    const CORE_SUITE: u32 = u32::from_be_bytes(*b"core");
    const DELETE: u32 = u32::from_be_bytes(*b"delo");

    std::thread::spawn(|| {
        let finder = b"com.apple.finder";
        let mut target = AEDesc {
            descriptor_type: 0,
            data_handle: std::ptr::null_mut(),
        };
        // SAFETY: `finder` outlives AECreateDesc, which copies it into
        // `target`; `target` is disposed of once, after its last use.
        let status = unsafe {
            if AECreateDesc(
                TYPE_APPLICATION_BUNDLE_ID,
                finder.as_ptr().cast(),
                finder.len() as isize,
                &mut target,
            ) != 0
            {
                return;
            }
            let status = AEDeterminePermissionToAutomateTarget(&target, CORE_SUITE, DELETE, 1);
            AEDisposeDesc(&mut target);
            status
        };
        if status != 0 {
            log::info!("Finder access for the Trash not granted ({status})");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(windows))]
    #[tokio::test]
    async fn a_temp_file_goes_to_the_trash() {
        let file = std::env::temp_dir().join(format!("ftpeach-trash-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&file, b"test").unwrap();

        let result = fs_move_to_recycle_bin(file.to_string_lossy().into_owned()).await;

        assert!(result.is_ok(), "{result:?}");
        assert!(!file.exists());
    }

    // /proc is a volume of its own where no Trash folder can be made, so the
    // crate would copy the item to the home Trash.
    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn a_volume_whose_trash_cannot_be_made_has_none() {
        assert!(!has_trash(Path::new("/proc/self/status")));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn test_volume() -> (PathBuf, u64, u32) {
        use std::os::unix::fs::MetadataExt;
        let root =
            std::env::temp_dir().join(format!("ftpeach-trash-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let volume = std::fs::metadata(&root).unwrap().dev();
        // SAFETY: getuid has no preconditions and cannot fail.
        (root, volume, unsafe { libc::getuid() })
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn unwritable_volume_trash_directories_are_refused() {
        use std::os::unix::fs::PermissionsExt;
        for subdirectory in ["", "files"] {
            let (root, volume, uid) = test_volume();
            let directory = root.join(format!(".Trash-{uid}")).join(subdirectory);
            std::fs::create_dir_all(&directory).unwrap();
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o555)).unwrap();

            let result = prepare_volume_trash(&root, volume);

            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
            std::fs::remove_dir_all(root).unwrap();
            assert!(result.is_none(), "{subdirectory}");
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn a_volume_trash_symlink_is_refused() {
        use std::os::unix::fs::symlink;
        let (root, volume, uid) = test_volume();
        let elsewhere = root.join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        symlink(&elsewhere, root.join(format!(".Trash-{uid}"))).unwrap();

        let result = prepare_volume_trash(&root, volume);

        std::fs::remove_dir_all(root).unwrap();
        assert!(result.is_none());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn a_shared_volume_trash_is_used_only_with_a_sticky_parent() {
        use std::os::unix::fs::PermissionsExt;
        for sticky in [false, true] {
            let (root, volume, uid) = test_volume();
            let shared_root = root.join(".Trash");
            let shared = shared_root.join(uid.to_string());
            std::fs::create_dir_all(&shared).unwrap();
            std::fs::set_permissions(
                &shared_root,
                std::fs::Permissions::from_mode(if sticky { 0o1777 } else { 0o755 }),
            )
            .unwrap();

            let result = prepare_volume_trash(&root, volume);
            let shared_is_ready = shared.join("files").is_dir() && shared.join("info").is_dir();
            let direct = root.join(format!(".Trash-{uid}"));
            let direct_is_ready = direct.join("files").is_dir() && direct.join("info").is_dir();

            std::fs::remove_dir_all(root).unwrap();
            assert!(result.is_some());
            assert_eq!(shared_is_ready, sticky);
            assert_eq!(direct_is_ready, !sticky);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_trash_directory_on_another_device_is_refused() {
        use std::os::unix::fs::MetadataExt;
        let volume = std::fs::metadata("/tmp").unwrap().dev();
        let trash =
            Path::new("/dev/shm").join(format!("ftpeach-trash-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&trash).unwrap();
        if std::fs::metadata(&trash).unwrap().dev() == volume {
            std::fs::remove_dir(&trash).unwrap();
            return;
        }

        let result = usable_trash_directory(&trash, volume);

        std::fs::remove_dir(&trash).unwrap();
        assert!(!result);
    }

    #[cfg(windows)]
    mod windows_tests {
        use super::windows_bin::*;
        use super::*;
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Foundation::{
            E_ABORT, E_ACCESSDENIED, ERROR_CANCELLED, ERROR_FILENAME_EXCED_RANGE,
        };
        use windows::Win32::UI::Shell::{
            COPYENGINE_E_ACCESS_DENIED_SRC, COPYENGINE_E_CANCELLED, COPYENGINE_E_DISK_FULL,
            COPYENGINE_E_PATH_NOT_FOUND_SRC, COPYENGINE_E_PATH_TOO_DEEP_SRC,
            COPYENGINE_E_RECYCLE_BIN_NOT_FOUND, COPYENGINE_E_RECYCLE_FORCE_NUKE,
            COPYENGINE_E_RECYCLE_PATH_TOO_LONG, COPYENGINE_E_RECYCLE_SIZE_TOO_BIG,
            COPYENGINE_E_REQUIRES_ELEVATION, COPYENGINE_E_SHARING_VIOLATION_SRC,
            COPYENGINE_E_USER_CANCELLED, COPYENGINE_S_USER_IGNORED, IFileOperationProgressSink,
            TSF_DELETE_RECYCLE_IF_POSSIBLE,
        };
        use windows::core::{ComObject, HRESULT};

        fn wide(path: &str) -> Vec<u16> {
            path.encode_utf16().chain([0]).collect()
        }

        // A share is the file-system stand's; here only that a fixed drive
        // keeps its Recycle Bin and a path with no volume has none.
        #[test]
        fn a_fixed_drive_has_a_recycle_bin() {
            let temp = std::env::temp_dir();
            assert!(has_recycle_bin(&wide(&temp.to_string_lossy())));
            assert!(has_recycle_bin(&encode_wide_nul(
                &std::fs::canonicalize(&temp).unwrap()
            )));
            assert!(!has_recycle_bin(&wide(
                r"\\no-such-host.invalid\share\file"
            )));
        }

        #[test]
        fn strip_verbatim_preserves_device_paths_and_normalizes_disk_and_unc() {
            assert_eq!(
                strip_verbatim_wide(&wide(r"\\?\C:\dir\a")),
                wide(r"C:\dir\a")
            );
            assert_eq!(
                strip_verbatim_wide(&wide(r"\\?\UNC\srv\share\a")),
                wide(r"\\srv\share\a")
            );
            assert_eq!(
                strip_verbatim_wide(&wide(r"\\?\Volume{0000}\a")),
                wide(r"\\?\Volume{0000}\a")
            );
        }

        #[test]
        fn pre_delete_refuses_permanent_delete_without_recycle_flag() {
            let sink = ComObject::new(DeleteProgressSink::new());
            let iface: IFileOperationProgressSink = sink.to_interface();

            // SAFETY: Direct COM interface call with a null optional `IShellItem`.
            let allowed =
                unsafe { iface.PreDeleteItem(TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32, None) };
            assert!(allowed.is_ok(), "{allowed:?}");
            assert_eq!(sink.first_failure.get(), None);

            // SAFETY: Direct COM interface call with `dwflags = 0` (permanent delete).
            let refused = unsafe { iface.PreDeleteItem(0, None) }.unwrap_err();
            assert_eq!(refused.code(), COPYENGINE_E_RECYCLE_FORCE_NUKE);
            assert_eq!(
                sink.first_failure.get(),
                Some(COPYENGINE_E_RECYCLE_FORCE_NUKE)
            );
            assert_eq!(
                classify_file_operation_outcome(sink.first_failure.get(), refused.code(), true)
                    .unwrap_err()
                    .code,
                ErrorCode::NoRecycleBin
            );
        }

        #[test]
        fn aborted_or_cancelled_file_operation_returns_cancelled() {
            let err = classify_file_operation_outcome(None, HRESULT(0), true).unwrap_err();
            assert_eq!(err.code, ErrorCode::Cancelled);

            for hr in [
                COPYENGINE_E_USER_CANCELLED,
                COPYENGINE_E_CANCELLED,
                COPYENGINE_S_USER_IGNORED,
                E_ABORT,
                HRESULT::from_win32(ERROR_CANCELLED.0),
            ] {
                let err = classify_file_operation_outcome(Some(hr), HRESULT(0), false).unwrap_err();
                assert_eq!(err.code, ErrorCode::Cancelled, "{hr:?}");
            }
        }

        #[test]
        fn outcome_precedence_and_hresult_classification() {
            assert_eq!(
                classify_file_operation_outcome(
                    Some(COPYENGINE_E_SHARING_VIOLATION_SRC),
                    E_ABORT,
                    true,
                )
                .unwrap_err()
                .code,
                ErrorCode::FileInUse
            );
            assert_eq!(
                classify_file_operation_outcome(None, E_ACCESSDENIED, false)
                    .unwrap_err()
                    .code,
                ErrorCode::PermissionDenied
            );
            for hr in [
                COPYENGINE_E_RECYCLE_BIN_NOT_FOUND,
                COPYENGINE_E_RECYCLE_FORCE_NUKE,
                COPYENGINE_E_RECYCLE_SIZE_TOO_BIG,
                COPYENGINE_E_RECYCLE_PATH_TOO_LONG,
                COPYENGINE_E_PATH_TOO_DEEP_SRC,
                HRESULT::from_win32(ERROR_FILENAME_EXCED_RANGE.0),
            ] {
                assert_eq!(
                    classify_file_operation_outcome(Some(hr), HRESULT(0), true)
                        .unwrap_err()
                        .code,
                    ErrorCode::NoRecycleBin,
                    "{hr:?}"
                );
            }
            for hr in [
                COPYENGINE_E_ACCESS_DENIED_SRC,
                COPYENGINE_E_REQUIRES_ELEVATION,
                E_ACCESSDENIED,
            ] {
                assert_eq!(
                    classify_file_operation_outcome(Some(hr), HRESULT(0), false)
                        .unwrap_err()
                        .code,
                    ErrorCode::PermissionDenied,
                    "{hr:?}"
                );
            }
            assert_eq!(
                classify_file_operation_outcome(
                    Some(COPYENGINE_E_PATH_NOT_FOUND_SRC),
                    HRESULT(0),
                    false,
                )
                .unwrap_err()
                .code,
                ErrorCode::NotFound
            );
            assert_eq!(
                classify_file_operation_outcome(Some(COPYENGINE_E_DISK_FULL), HRESULT(0), false)
                    .unwrap_err()
                    .code,
                ErrorCode::StorageFull
            );
            assert!(classify_file_operation_outcome(Some(HRESULT(1)), HRESULT(0), false).is_ok());
        }

        #[tokio::test]
        async fn temp_file_moves_to_recycle_bin_and_leaves_bin_clean() {
            let root =
                std::env::temp_dir().join(format!("ftpeach-bin-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&root).unwrap();
            let file = root.join("sample.txt");
            std::fs::write(&file, b"hello").unwrap();
            let canonical = std::fs::canonicalize(&file).unwrap();

            let result = move_to_bin_on_sta_thread(canonical, true).await;

            let exists_after = file.exists();
            let _ = std::fs::remove_dir_all(&root);
            assert!(result.is_ok(), "{result:?}");
            assert!(!exists_after, "file should have moved to the Recycle Bin");
        }

        #[tokio::test]
        async fn locked_file_and_folder_return_file_in_use_and_stay_intact() {
            let root =
                std::env::temp_dir().join(format!("ftpeach-bin-lock-{}", uuid::Uuid::new_v4()));
            let folder = root.join("bundle");
            std::fs::create_dir_all(&folder).unwrap();
            let locked = folder.join("locked.txt");
            let sibling = folder.join("sibling.txt");
            std::fs::write(&locked, b"keep-locked").unwrap();
            std::fs::write(&sibling, b"keep-sibling").unwrap();

            // Open exclusively without FILE_SHARE_DELETE so recycling must fail.
            let _lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&locked)
                .unwrap();

            let file_result = fs_move_to_recycle_bin(locked.to_string_lossy().into_owned()).await;
            let folder_result = fs_move_to_recycle_bin(folder.to_string_lossy().into_owned()).await;
            drop(_lock);

            let locked_content = std::fs::read(&locked).ok();
            let sibling_content = std::fs::read(&sibling).ok();
            let _ = std::fs::remove_dir_all(&root);

            assert_eq!(file_result.unwrap_err().code, ErrorCode::FileInUse);
            assert_eq!(folder_result.unwrap_err().code, ErrorCode::FileInUse);
            assert_eq!(locked_content.as_deref(), Some(b"keep-locked".as_slice()));
            assert_eq!(sibling_content.as_deref(), Some(b"keep-sibling".as_slice()));
        }

        #[tokio::test]
        async fn long_path_over_max_path_moves_to_recycle_bin() {
            let root =
                std::env::temp_dir().join(format!("ftpeach-bin-long-{}", uuid::Uuid::new_v4()));
            let mut dir = PathBuf::from(format!(r"\\?\{}", root.display()));
            for i in 0..6 {
                dir.push(format!("segment_{i:02}_{}", "a".repeat(40)));
            }
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join("deep_file.txt");
            std::fs::write(&file, b"deep-data").unwrap();
            let canonical = std::fs::canonicalize(&file).unwrap();
            let plain_len = strip_verbatim_wide(&encode_wide_nul(&canonical)).len() - 1;
            assert!(
                plain_len > 260,
                "expected path > 260 chars, got {plain_len}"
            );

            let result = move_to_bin_on_sta_thread(canonical, true).await;
            let exists_after = file.exists();
            let _ = std::fs::remove_dir_all(PathBuf::from(format!(r"\\?\{}", root.display())));

            assert!(result.is_ok(), "long path recycle result: {result:?}");
            assert!(!exists_after);
        }

        #[tokio::test]
        async fn batch_recycle_handles_locked_unrecyclable_and_normal_items_in_one_pass() {
            let root =
                std::env::temp_dir().join(format!("ftpeach-bin-batch-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let ok1 = root.join("ok1.txt");
            let locked = root.join("locked.txt");
            let ok2 = root.join("ok2.txt");
            std::fs::write(&ok1, b"first").unwrap();
            std::fs::write(&locked, b"held").unwrap();
            std::fs::write(&ok2, b"second").unwrap();

            let _lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&locked)
                .unwrap();

            let candidates = vec![
                (0, std::fs::canonicalize(&ok1).unwrap()),
                (1, std::fs::canonicalize(&locked).unwrap()),
                (2, PathBuf::from(r"\\no-such-host.invalid\share\file.txt")),
                (3, std::fs::canonicalize(&ok2).unwrap()),
            ];
            let mut results: Vec<CommandResult<()>> = (0..4).map(|_| Ok(())).collect();
            move_batch_on_sta_thread(candidates, &mut results, true).await;
            drop(_lock);

            let ok1_exists = ok1.exists();
            let locked_content = std::fs::read(&locked).ok();
            let ok2_exists = ok2.exists();
            let _ = std::fs::remove_dir_all(&root);

            assert!(results[0].is_ok(), "ok1 should succeed: {:?}", results[0]);
            assert_eq!(results[1].as_ref().unwrap_err().code, ErrorCode::FileInUse);
            assert_eq!(
                results[2].as_ref().unwrap_err().code,
                ErrorCode::NoRecycleBin
            );
            assert!(results[3].is_ok(), "ok2 should succeed: {:?}", results[3]);
            assert!(!ok1_exists, "ok1 should be recycled");
            assert_eq!(locked_content.as_deref(), Some(b"held".as_slice()));
            assert!(!ok2_exists, "ok2 should be recycled");
        }

        #[tokio::test]
        async fn batch_recycle_rejects_junction_without_blocking_siblings() {
            let root = std::env::temp_dir()
                .join(format!("ftpeach-bin-batch-link-{}", uuid::Uuid::new_v4()));
            let external = root.join("external");
            let work = root.join("work");
            std::fs::create_dir_all(&external).unwrap();
            std::fs::create_dir_all(&work).unwrap();
            let keep = external.join("keep.txt");
            let junction = work.join("link");
            let sibling = work.join("sibling.txt");
            std::fs::write(&keep, b"external-data").unwrap();
            std::fs::write(&sibling, b"bye").unwrap();
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&junction)
                .arg(&external)
                .output()
                .unwrap();
            assert!(status.status.success());

            let results = fs_move_batch_to_recycle_bin(vec![
                junction.to_string_lossy().into_owned(),
                sibling.to_string_lossy().into_owned(),
            ])
            .await;

            let keep_content = std::fs::read(&keep).ok();
            let junction_exists = std::fs::symlink_metadata(&junction).is_ok();
            let sibling_exists = sibling.exists();
            let _ = std::fs::remove_dir(&junction);
            let _ = std::fs::remove_dir_all(&root);

            assert_eq!(
                results[0].as_ref().unwrap_err().code,
                ErrorCode::LinkNotFollowed
            );
            assert!(
                results[1].is_ok(),
                "sibling should be recycled: {:?}",
                results[1]
            );
            assert!(junction_exists, "junction should stay intact");
            assert_eq!(keep_content.as_deref(), Some(b"external-data".as_slice()));
            assert!(!sibling_exists, "sibling should be removed");
        }
    }

    #[test]
    fn portal_trash_status_accepts_only_success_code() {
        assert!(interpret_portal_trash_status(1).is_ok());
        assert!(interpret_portal_trash_status(0).is_err());
        assert!(interpret_portal_trash_status(2).is_err());
    }

    #[test]
    fn format_trash_info_encodes_spaces_and_special_characters() {
        assert_eq!(
            format_trash_info(b"/home/alex/my file #1?.txt", "2026-12-16T00:30:00"),
            "[Trash Info]\nPath=/home/alex/my%20file%20%231%3F.txt\nDeletionDate=2026-12-16T00:30:00\n"
        );
    }

    #[test]
    fn trash_io_error_classification_distinguishes_access_space_and_missing_from_no_bin() {
        assert_eq!(
            classify_trash_io_error(&std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                .code,
            ErrorCode::PermissionDenied
        );
        assert_eq!(
            classify_trash_io_error(&std::io::Error::from(std::io::ErrorKind::StorageFull)).code,
            ErrorCode::StorageFull
        );
        assert_eq!(
            classify_trash_io_error(&std::io::Error::from(std::io::ErrorKind::NotFound)).code,
            ErrorCode::NotFound
        );
        assert_eq!(
            classify_trash_io_error(&std::io::Error::other("unsupported volume")).code,
            ErrorCode::NoRecycleBin
        );

        let wrapped =
            anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                .context("portal refused; host Trash fallback failed");
        assert_eq!(
            classify_flatpak_trash_error(&wrapped).code,
            ErrorCode::PermissionDenied
        );
        let no_io = anyhow::anyhow!("portal refused; no writable Trash directory");
        assert_eq!(
            classify_flatpak_trash_error(&no_io).code,
            ErrorCode::NoRecycleBin
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn move_to_host_trash_preserves_orphaned_file_in_trash_files() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-trash-orphan-{}", uuid::Uuid::new_v4()));
        let trash_files = root.join(".local/share/Trash/files");
        let trash_info = root.join(".local/share/Trash/info");
        std::fs::create_dir_all(&trash_files).unwrap();
        std::fs::create_dir_all(&trash_info).unwrap();
        // Orphaned file in Trash/files/ with no corresponding .trashinfo
        std::fs::write(trash_files.join("note.txt"), b"orphan-keep").unwrap();
        let target = root.join("note.txt");
        std::fs::write(&target, b"new-trashed").unwrap();

        let res = move_to_host_trash_with_home(&target, Some(&root));
        assert!(res.is_ok(), "move_to_host_trash failed: {res:?}");
        assert!(!target.exists());
        assert_eq!(
            std::fs::read(trash_files.join("note.txt")).unwrap(),
            b"orphan-keep"
        );
        assert_eq!(
            std::fs::read(trash_files.join("note.txt.1")).unwrap(),
            b"new-trashed"
        );
        assert!(trash_info.join("note.txt.1.trashinfo").exists());
        assert!(!trash_info.join("note.txt.trashinfo").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn move_to_host_trash_moves_read_only_0444_file() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("ftpeach-trash-ro-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("readonly.txt");
        std::fs::write(&target, b"immutable-content").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o444)).unwrap();

        let res = move_to_host_trash_with_home(&target, Some(&root));
        assert!(res.is_ok(), "0444 file should move to Trash: {res:?}");
        assert!(!target.exists());
        assert_eq!(
            std::fs::read(root.join(".local/share/Trash/files/readonly.txt")).unwrap(),
            b"immutable-content"
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
