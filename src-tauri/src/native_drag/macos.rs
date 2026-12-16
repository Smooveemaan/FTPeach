//! Native OS drag-and-drop for remote files, macOS implementation.
//!
//! Dragging remote files out to Finder uses `NSFilePromiseProvider` (`NSPasteboardWriting`).
//! The drag gesture begins immediately (`beginDraggingSessionWithItems:event:source:`)
//! without downloading in advance, so holding the mouse button does not race against network downloads.
//! Unlike Windows (which streams bytes into a virtual COM object), macOS Finder promises files to
//! the destination folder: the download runs after the user releases the mouse (drop), inside
//! `NSFilePromiseProviderDelegate::filePromiseProvider:writePromiseToURL:completionHandler:`.
//!
//! Once dropped into Finder, each item appears in the Transfers panel as an active transfer
//! with real-time progress, applies macOS download quarantine (`com.apple.quarantine`), and signals
//! success or cancellation back to Finder via the promise completion handler.

use super::DragOutFile;
use super::report::TransferReporter;
use crate::transfer::transfer_pool::TransferPool;
use tauri::Window;

/// Resolves the Apple Uniform Type Identifier (UTI) for a file name or directory.
#[allow(dead_code)]
pub fn uti_for_file(name: &str, is_directory: bool) -> &'static str {
    if is_directory {
        return "public.folder";
    }
    let ext = name
        .rsplit('.')
        .next()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "txt" | "log" | "md" | "markdown" => "public.plain-text",
        "html" | "htm" => "public.html",
        "json" => "public.json",
        "xml" => "public.xml",
        "png" => "public.png",
        "jpg" | "jpeg" => "public.jpeg",
        "gif" => "com.compuserve.gif",
        "svg" => "public.svg-image",
        "pdf" => "com.adobe.pdf",
        "zip" => "public.zip-archive",
        "tar" => "public.tar-archive",
        "gz" => "org.gnu.gnu-zip-archive",
        "mp3" => "public.mp3",
        "mp4" => "public.mpeg-4",
        "mov" => "com.apple.quicktime-movie",
        "dmg" => "com.apple.disk-image-udif",
        _ => "public.data",
    }
}

/// Extracts a clean file or directory basename safe for POSIX filesystems.
#[allow(dead_code)]
pub fn clean_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
    if base.is_empty() || base == "." || base == ".." {
        "download".to_string()
    } else {
        base.replace('/', "_").replace('\0', "")
    }
}

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::super::report::DragOutBatchGuard;
    use super::*;
    use crate::ipc::{CommandError, ErrorCode};
    use crate::transfer::progress::{FolderFile, ProgressInfo};
    use crate::transfer::transfer_pool::TaskFn;
    use anyhow::{Context, Result, bail};
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::ffi::{CStr, CString, OsStr, c_char, c_void};
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex, Once};
    use tokio::sync::oneshot;

    const OBJC_ASSOCIATION_ASSIGN: usize = 0;
    const OBJC_ASSOCIATION_RETAIN: usize = 0x301;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x08000100;
    const K_CFURL_POSIX_PATH_STYLE: isize = 0;
    const NS_USER_CANCELLED_ERROR: isize = 3072;

    #[link(name = "AppKit", kind = "framework")]
    #[link(name = "CoreFoundation", kind = "framework")]
    #[link(name = "objc", kind = "dylib")]
    unsafe extern "C" {
        fn objc_getClass(name: *const c_char) -> *const c_void;
        fn sel_registerName(name: *const c_char) -> *const c_void;
        fn objc_msgSend();
        fn objc_msgSendSuper();
        fn objc_allocateClassPair(
            superclass: *const c_void,
            name: *const c_char,
            extra_bytes: usize,
        ) -> *mut c_void;
        fn objc_registerClassPair(cls: *mut c_void);
        fn class_addMethod(
            cls: *mut c_void,
            name: *const c_void,
            imp: *const (),
            types: *const c_char,
        ) -> u8;
        fn objc_setAssociatedObject(
            object: *const c_void,
            key: *const c_void,
            value: *const c_void,
            policy: usize,
        );
        fn objc_getAssociatedObject(object: *const c_void, key: *const c_void) -> *const c_void;

        fn CFRelease(cf: *const c_void);
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> *const c_void;
        #[allow(dead_code)]
        fn CFURLCreateWithFileSystemPath(
            allocator: *const c_void,
            file_path: *const c_void,
            path_style: isize,
            is_directory: u8,
        ) -> *const c_void;
        fn CFURLCopyFileSystemPath(an_url: *const c_void, path_style: isize) -> *const c_void;
        fn CFStringGetLength(the_string: *const c_void) -> isize;
        fn CFStringGetCString(
            the_string: *const c_void,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> u8;

        fn _Block_copy(block: *const c_void) -> *const c_void;
        fn _Block_release(block: *const c_void);
    }

    #[repr(C)]
    struct ObjcSuper {
        receiver: *const c_void,
        super_class: *const c_void,
    }

    /// Owns a `+1` retained Objective-C object (`alloc`/`init`) and sends `release` on drop.
    struct ObjcOwned(*const c_void);

    impl ObjcOwned {
        fn as_ptr(&self) -> *const c_void {
            self.0
        }
    }

    impl Drop for ObjcOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let release: unsafe extern "C" fn(*const c_void, *const c_void) =
                        std::mem::transmute(objc_msgSend as *const ());
                    release(self.0, sel_registerName(c"release".as_ptr()));
                }
            }
        }
    }

    unsafe fn send_super_dealloc(this: *const c_void) {
        unsafe {
            let sup = ObjcSuper {
                receiver: this,
                super_class: objc_getClass(c"NSObject".as_ptr()),
            };
            let msg_send_super: unsafe extern "C" fn(*const ObjcSuper, *const c_void) =
                std::mem::transmute(objc_msgSendSuper as *const ());
            msg_send_super(&sup, sel_registerName(c"dealloc".as_ptr()));
        }
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSRect {
        origin: NSPoint,
        size: NSSize,
    }

    unsafe fn prepare_drag_images(
        items: *const c_void,
        view: *const c_void,
        event: *const c_void,
        types: &[&str],
    ) -> Result<()> {
        if event.is_null() {
            bail!("No current event available for drag session");
        }
        unsafe {
            let point: unsafe extern "C" fn(*const c_void, *const c_void) -> NSPoint =
                std::mem::transmute(objc_msgSend as *const ());
            let convert: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                NSPoint,
                *const c_void,
            ) -> NSPoint = std::mem::transmute(objc_msgSend as *const ());
            let origin = convert(
                view,
                sel_registerName(c"convertPoint:fromView:".as_ptr()),
                point(event, sel_registerName(c"locationInWindow".as_ptr())),
                std::ptr::null(),
            );
            let send: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let send_arg: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                *const c_void,
            ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
            let workspace = send(
                objc_getClass(c"NSWorkspace".as_ptr()),
                sel_registerName(c"sharedWorkspace".as_ptr()),
            );
            let count: unsafe extern "C" fn(*const c_void, *const c_void) -> usize =
                std::mem::transmute(objc_msgSend as *const ());
            let at: unsafe extern "C" fn(*const c_void, *const c_void, usize) -> *const c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let set_frame: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                NSRect,
                *const c_void,
            ) = std::mem::transmute(objc_msgSend as *const ());
            for index in 0..count(items, sel_registerName(c"count".as_ptr())) {
                let item = at(items, sel_registerName(c"objectAtIndex:".as_ptr()), index);
                let file_type = cf_string(types.get(index).copied().unwrap_or("public.data"))
                    .context("failed to allocate icon type")?;
                let image = send_arg(
                    workspace,
                    sel_registerName(c"iconForFileType:".as_ptr()),
                    file_type.0,
                );
                if image.is_null() {
                    bail!("No file icon available for drag session");
                }
                // AppKit requires a nonempty frame and image before starting the session.
                set_frame(
                    item,
                    sel_registerName(c"setDraggingFrame:contents:".as_ptr()),
                    NSRect {
                        origin,
                        size: NSSize {
                            width: 32.0,
                            height: 32.0,
                        },
                    },
                    image,
                );
            }
            Ok(())
        }
    }

    #[repr(C)]
    struct BlockLiteral {
        _isa: *const c_void,
        _flags: i32,
        _reserved: i32,
        invoke: unsafe extern "C" fn(*const c_void, *const c_void),
        _descriptor: *const c_void,
    }

    struct CfRef(*const c_void);
    impl Drop for CfRef {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn cf_string(s: &str) -> Option<CfRef> {
        let c_str = CString::new(s).ok()?;
        let ptr = unsafe {
            CFStringCreateWithCString(std::ptr::null(), c_str.as_ptr(), K_CF_STRING_ENCODING_UTF8)
        };
        if ptr.is_null() {
            None
        } else {
            Some(CfRef(ptr))
        }
    }

    fn cf_url_to_path(cf_url: *const c_void) -> Option<PathBuf> {
        if cf_url.is_null() {
            return None;
        }
        let path_cf = unsafe { CFURLCopyFileSystemPath(cf_url, K_CFURL_POSIX_PATH_STYLE) };
        if path_cf.is_null() {
            return None;
        }
        let _guard = CfRef(path_cf);
        unsafe {
            let len = CFStringGetLength(path_cf);
            let max_bytes = (len * 4 + 1) as usize;
            let mut buf = vec![0u8; max_bytes];
            let ok = CFStringGetCString(
                path_cf,
                buf.as_mut_ptr() as *mut _,
                max_bytes as isize,
                K_CF_STRING_ENCODING_UTF8,
            );
            if ok != 0 {
                CStr::from_ptr(buf.as_ptr() as *const _)
                    .to_str()
                    .ok()
                    .map(PathBuf::from)
            } else {
                None
            }
        }
    }

    unsafe fn invoke_completion_handler(handler: *const c_void, error: *const c_void) {
        if !handler.is_null() {
            unsafe {
                let block = &*(handler as *const BlockLiteral);
                (block.invoke)(handler, error);
            }
        }
    }

    unsafe fn alloc_ns_error(domain_str: &str, code: isize) -> ObjcOwned {
        unsafe {
            let cls_nserror = objc_getClass(c"NSError".as_ptr());
            if cls_nserror.is_null() {
                return ObjcOwned(std::ptr::null());
            }
            let domain = cf_string(domain_str);
            let msg_send_0: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_send_init: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                *const c_void,
                isize,
                *const c_void,
            ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
            let allocated = msg_send_0(cls_nserror, sel_registerName(c"alloc".as_ptr()));
            if allocated.is_null() {
                return ObjcOwned(std::ptr::null());
            }
            ObjcOwned(msg_send_init(
                allocated,
                sel_registerName(c"initWithDomain:code:userInfo:".as_ptr()),
                domain.as_ref().map_or(std::ptr::null(), |d| d.0),
                code,
                std::ptr::null(),
            ))
        }
    }

    unsafe fn create_ns_error(description: &str) -> ObjcOwned {
        let _ = description;
        unsafe { alloc_ns_error("com.smooveemaan.ftpeach", 1) }
    }

    /// Standard Cocoa cancellation error (`NSCocoaErrorDomain` / `NSUserCancelledError`),
    /// so Finder cancels the file promise silently without showing an error alert.
    unsafe fn create_ns_cancelled_error() -> ObjcOwned {
        unsafe { alloc_ns_error("NSCocoaErrorDomain", NS_USER_CANCELLED_ERROR) }
    }

    static DRAG_SOURCE_KEY: u8 = 0;
    static PROMISE_CONTEXT_KEY: u8 = 0;
    static PROMISE_DELEGATE_KEY: u8 = 0;
    static REGISTER_CLASSES: Once = Once::new();

    struct DragSourceContext {
        sender: Mutex<Option<oneshot::Sender<Result<()>>>>,
        window: Option<Window>,
    }

    impl DragSourceContext {
        fn started(&self, result: Result<()>) {
            if let Err(error) = result
                && let Some(sender) = self.sender.lock().unwrap().take()
            {
                let _ = sender.send(Err(error));
            }
        }
    }

    /// Coordinates `transfer:dragOutBatch` across active `promise_write` tasks
    /// belonging to one drag session. Opens lazily when the first write starts
    /// (so cancelled drags and Finder-skipped promises emit nothing) and closes
    /// once no write from this session remains in flight.
    struct PromiseBatch {
        reporter: TransferReporter,
        state: Mutex<PromiseBatchState>,
    }

    struct PromiseBatchState {
        in_flight: usize,
        guard: Option<DragOutBatchGuard>,
    }

    impl PromiseBatch {
        fn new(reporter: TransferReporter) -> Arc<Self> {
            Arc::new(Self {
                reporter,
                state: Mutex::new(PromiseBatchState {
                    in_flight: 0,
                    guard: None,
                }),
            })
        }

        fn begin_write(self: &Arc<Self>) -> PromiseWriteGuard {
            let mut state = self.state.lock().unwrap();
            state.in_flight += 1;
            if state.guard.is_none() {
                state.guard = Some(self.reporter.begin_batch());
            }
            PromiseWriteGuard(self.clone())
        }

        fn finish_write(&self) {
            let guard = {
                let mut state = self.state.lock().unwrap();
                state.in_flight = state.in_flight.saturating_sub(1);
                if state.in_flight == 0 {
                    state.guard.take()
                } else {
                    None
                }
            };
            drop(guard);
        }
    }

    /// Ensures a started `promise_write` task releases its batch slot when it
    /// completes, exits early, or panics.
    struct PromiseWriteGuard(Arc<PromiseBatch>);

    impl Drop for PromiseWriteGuard {
        fn drop(&mut self) {
            self.0.finish_write();
        }
    }

    struct PromiseContext {
        file: DragOutFile,
        reporter: TransferReporter,
        pool: TransferPool,
        origin_base: String,
        batch: Arc<PromiseBatch>,
    }

    impl PromiseContext {
        fn new(
            file: DragOutFile,
            reporter: TransferReporter,
            pool: TransferPool,
            origin_base: String,
            batch: Arc<PromiseBatch>,
        ) -> Arc<Self> {
            Arc::new(Self {
                file,
                reporter,
                pool,
                origin_base,
                batch,
            })
        }
    }

    extern "C" fn drag_source_mask(
        _this: *const c_void,
        _sel: *const c_void,
        _session: *const c_void,
        _context: isize,
    ) -> usize {
        1 // NSDragOperationCopy
    }

    extern "C" fn drag_source_ended(
        this: *const c_void,
        _sel: *const c_void,
        _session: *const c_void,
        _ended_at: NSPoint,
        _operation: usize,
    ) {
        unsafe {
            let ptr = objc_getAssociatedObject(this, &DRAG_SOURCE_KEY as *const _ as *const c_void);
            if !ptr.is_null() {
                let ctx = &*(ptr as *const DragSourceContext);
                if let Some(window) = &ctx.window {
                    let send: unsafe extern "C" fn(*const c_void, *const c_void) -> usize =
                        std::mem::transmute(objc_msgSend as *const ());
                    let buttons = send(
                        objc_getClass(c"NSEvent".as_ptr()),
                        sel_registerName(c"pressedMouseButtons".as_ptr()),
                    );
                    crate::native_drag::report_motion(window, true, buttons & 1 != 0);
                }
                let sender = ctx.sender.lock().unwrap().take();
                if let Some(sender) = sender {
                    let _ = sender.send(Ok(()));
                }
            }
        }
    }

    extern "C" fn drag_source_moved(
        this: *const c_void,
        _sel: *const c_void,
        _session: *const c_void,
        _point: NSPoint,
    ) {
        unsafe {
            let ptr = objc_getAssociatedObject(this, &DRAG_SOURCE_KEY as *const _ as *const c_void);
            if !ptr.is_null() {
                let ctx = &*(ptr as *const DragSourceContext);
                if let Some(window) = &ctx.window {
                    crate::native_drag::report_motion(window, false, false);
                }
            }
        }
    }

    extern "C" fn drag_source_dealloc(this: *const c_void, _sel: *const c_void) {
        unsafe {
            let ptr = objc_getAssociatedObject(this, &DRAG_SOURCE_KEY as *const _ as *const c_void);
            if !ptr.is_null() {
                objc_setAssociatedObject(
                    this,
                    &DRAG_SOURCE_KEY as *const _ as *const c_void,
                    std::ptr::null(),
                    OBJC_ASSOCIATION_ASSIGN,
                );
                drop(Arc::from_raw(ptr as *const DragSourceContext));
            }
            send_super_dealloc(this);
        }
    }

    extern "C" fn promise_delegate_dealloc(this: *const c_void, _sel: *const c_void) {
        unsafe {
            let ptr =
                objc_getAssociatedObject(this, &PROMISE_CONTEXT_KEY as *const _ as *const c_void);
            if !ptr.is_null() {
                objc_setAssociatedObject(
                    this,
                    &PROMISE_CONTEXT_KEY as *const _ as *const c_void,
                    std::ptr::null(),
                    OBJC_ASSOCIATION_ASSIGN,
                );
                drop(Arc::from_raw(ptr as *const PromiseContext));
            }
            send_super_dealloc(this);
        }
    }

    extern "C" fn promise_file_name(
        this: *const c_void,
        _sel: *const c_void,
        _provider: *const c_void,
        _file_type: *const c_void,
    ) -> *const c_void {
        unsafe {
            let ptr =
                objc_getAssociatedObject(this, &PROMISE_CONTEXT_KEY as *const _ as *const c_void);
            if ptr.is_null() {
                return std::ptr::null();
            }
            let ctx = &*(ptr as *const PromiseContext);
            let name = clean_file_name(&ctx.file.name);
            let cf = cf_string(&name);
            cf.map_or(std::ptr::null(), |s| {
                let p = s.0;
                std::mem::forget(s);
                let autorelease: unsafe extern "C" fn(
                    *const c_void,
                    *const c_void,
                ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
                autorelease(p, sel_registerName(c"autorelease".as_ptr()))
            })
        }
    }

    extern "C" fn promise_write(
        this: *const c_void,
        _sel: *const c_void,
        _provider: *const c_void,
        url: *const c_void,
        completion_handler: *const c_void,
    ) {
        let ptr = unsafe {
            objc_getAssociatedObject(this, &PROMISE_CONTEXT_KEY as *const _ as *const c_void)
        };
        if ptr.is_null() || completion_handler.is_null() {
            if !completion_handler.is_null() {
                unsafe {
                    let err = create_ns_error("Internal error in drag-out context");
                    invoke_completion_handler(completion_handler, err.as_ptr());
                }
            }
            return;
        }
        let ctx_arc: Arc<PromiseContext> = unsafe {
            let raw = ptr as *const PromiseContext;
            Arc::increment_strong_count(raw);
            Arc::from_raw(raw)
        };
        let dest_path = match cf_url_to_path(url) {
            Some(p) => p,
            None => {
                unsafe {
                    let err = create_ns_error("Invalid destination URL from Finder");
                    invoke_completion_handler(completion_handler, err.as_ptr());
                }
                return;
            }
        };
        let write_guard = ctx_arc.batch.begin_write();
        let retained_handler = unsafe { _Block_copy(completion_handler) as usize };

        tauri::async_runtime::spawn(async move {
            let _write_guard = write_guard;
            let outcome = perform_promise_download(ctx_arc, dest_path).await;
            let handler = retained_handler as *const c_void;
            unsafe {
                match outcome {
                    Ok(()) => {
                        invoke_completion_handler(handler, std::ptr::null());
                    }
                    Err(err) => {
                        let ns_err = if CommandError::from_anyhow(&err).code == ErrorCode::Cancelled
                        {
                            create_ns_cancelled_error()
                        } else {
                            create_ns_error(&err.to_string())
                        };
                        invoke_completion_handler(handler, ns_err.as_ptr());
                    }
                }
                _Block_release(handler);
            }
        });
    }

    /// A dot-prefixed staging directory beside the destination on the same
    /// volume. Keeping drag-out downloads here prevents Finder and Desktop from
    /// showing temporary `.ftpeach-resume.json` sidecars during transfer, and
    /// removing it on drop leaves no partial or sidecar litter if the user stops
    /// the drag-out.
    pub(super) struct HiddenDragStage {
        dir: PathBuf,
    }

    impl HiddenDragStage {
        pub(super) async fn create(parent: &Path) -> Result<Self> {
            let dir = parent.join(format!(".ftpeach-drag-{}", uuid::Uuid::new_v4()));
            tokio::fs::create_dir_all(&dir).await?;
            Ok(Self { dir })
        }

        pub(super) fn file_path(&self, file_name: impl AsRef<Path>) -> PathBuf {
            self.dir.join(file_name)
        }
    }

    impl Drop for HiddenDragStage {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    struct PlannedFile {
        remote_path: String,
        rel_path: String,
        local_path: PathBuf,
        size: u64,
    }

    async fn perform_promise_download(ctx: Arc<PromiseContext>, dest_path: PathBuf) -> Result<()> {
        let transfer_id = uuid::Uuid::new_v4().to_string();
        // A directory's listed size on the server is its inode size, not the
        // sum of its files; leave total unknown until download_directory scans.
        let initial_total = if ctx.file.is_directory {
            None
        } else {
            ctx.file.size
        };
        ctx.reporter.started_at(
            &transfer_id,
            &ctx.file,
            initial_total,
            Some(dest_path.to_string_lossy().into_owned()),
        );
        ctx.reporter.status(&transfer_id, "progress");

        if ctx.file.is_directory {
            download_directory(ctx.clone(), transfer_id.clone(), dest_path).await
        } else {
            download_single_file(ctx.clone(), transfer_id.clone(), dest_path).await
        }
    }

    async fn download_single_file(
        ctx: Arc<PromiseContext>,
        transfer_id: String,
        dest_path: PathBuf,
    ) -> Result<()> {
        let result = download_single_file_inner(ctx.clone(), &transfer_id, &dest_path).await;
        match result {
            Ok((final_bytes, final_total)) => {
                ctx.reporter.done(&transfer_id, final_bytes, final_total);
                Ok(())
            }
            Err(err) => {
                let cmd_err = CommandError::from_anyhow(&err);
                ctx.reporter.error(&transfer_id, cmd_err);
                Err(err)
            }
        }
    }

    async fn download_single_file_inner(
        ctx: Arc<PromiseContext>,
        transfer_id: &str,
        dest_path: &Path,
    ) -> Result<(u64, Option<u64>)> {
        crate::local_fs::filesystem_safety::validate_write_destination(dest_path).await?;
        crate::local_fs::filesystem_safety::ensure_path_no_reparse_points_now(dest_path)?;
        let parent = dest_path
            .parent()
            .context("drag-out destination has no parent directory")?;
        tokio::fs::create_dir_all(parent).await?;
        let stage = HiddenDragStage::create(parent).await?;
        let file_name = dest_path
            .file_name()
            .unwrap_or_else(|| OsStr::new("download"));
        let staged_path = stage.file_path(file_name);

        let total = ctx.file.size;
        let reporter = ctx.reporter.clone();
        let id_for_progress = transfer_id.to_string();
        let sink = Arc::new(move |info: ProgressInfo| {
            if let ProgressInfo::Progress { bytes, total } = info {
                reporter.progress(&id_for_progress, bytes, Some(total));
            }
        });

        let remote_path = ctx.file.remote_path.clone();
        let target = staged_path.clone();
        let task: TaskFn = Box::new(move |backend| {
            Box::pin(async move { backend.download(&remote_path, &target, false, sink).await })
        });

        let outcome = ctx.pool.run(transfer_id.to_string(), task).await;
        match outcome {
            Ok(()) => {
                let origin = crate::local_fs::provenance::Origin::for_url(
                    &ctx.origin_base,
                    &ctx.file.remote_path,
                );
                crate::local_fs::provenance::mark(&staged_path, &origin);
                {
                    let _mutation = crate::local_fs::mutations::guard().read().await;
                    crate::local_fs::filesystem_safety::ensure_path_no_reparse_points_now(
                        dest_path,
                    )?;
                    crate::protocol::transfer_file::rename_no_replace(&staged_path, dest_path)
                        .await?;
                }
                drop(stage);
                let final_bytes = tokio::fs::metadata(dest_path)
                    .await
                    .map(|m| m.len())
                    .unwrap_or_else(|_| total.unwrap_or(0));
                Ok((final_bytes, total.or(Some(final_bytes))))
            }
            Err(err) => {
                let cmd_err = CommandError::from_anyhow(&err);
                if cmd_err.code == ErrorCode::Cancelled {
                    crate::transfer::paused_downloads::preserve_drag_out_stage(
                        transfer_id,
                        &staged_path,
                        dest_path,
                    )
                    .await;
                }
                drop(stage);
                Err(err)
            }
        }
    }

    struct DirectoryProgress {
        completed_bytes: u64,
        in_flight: HashMap<usize, u64>,
        high_water: u64,
        total_bytes: u64,
    }

    impl DirectoryProgress {
        fn new(total_bytes: u64) -> Self {
            Self {
                completed_bytes: 0,
                in_flight: HashMap::new(),
                high_water: 0,
                total_bytes,
            }
        }

        fn emit(&mut self, reporter: &TransferReporter, id: &str, file: Option<FolderFile>) {
            let active: u64 = self
                .in_flight
                .values()
                .fold(0u64, |acc, &b| acc.saturating_add(b));
            let sum = self.completed_bytes.saturating_add(active);
            let emitted = sum.max(self.high_water);
            self.high_water = emitted;
            reporter.progress_file(id, emitted, Some(self.total_bytes.max(emitted)), file);
        }

        fn on_file_progress(
            &mut self,
            index: usize,
            bytes: u64,
            reporter: &TransferReporter,
            id: &str,
            file: FolderFile,
        ) {
            self.in_flight.insert(index, bytes);
            self.emit(reporter, id, Some(file));
        }

        fn on_file_done(
            &mut self,
            index: usize,
            actual_size: u64,
            reporter: &TransferReporter,
            id: &str,
            file: FolderFile,
        ) {
            self.in_flight.remove(&index);
            self.completed_bytes = self.completed_bytes.saturating_add(actual_size);
            self.emit(reporter, id, Some(file));
        }

        fn finish(&self) -> (u64, u64) {
            let final_bytes = self.completed_bytes.max(self.high_water);
            let final_total = self.total_bytes.max(final_bytes);
            (final_bytes, final_total)
        }
    }

    async fn download_directory(
        ctx: Arc<PromiseContext>,
        transfer_id: String,
        dest_dir: PathBuf,
    ) -> Result<()> {
        match download_directory_inner(ctx.clone(), &transfer_id, &dest_dir).await {
            Ok((final_bytes, final_total)) => {
                ctx.reporter
                    .done(&transfer_id, final_bytes, Some(final_total));
                Ok(())
            }
            Err(err) => {
                let cmd_err = CommandError::from_anyhow(&err);
                ctx.reporter.error(&transfer_id, cmd_err);
                Err(err)
            }
        }
    }

    async fn download_directory_inner(
        ctx: Arc<PromiseContext>,
        transfer_id: &str,
        dest_dir: &Path,
    ) -> Result<(u64, u64)> {
        let cancel_hook = ctx.pool.watch_cancel(transfer_id);
        let cancel_token = cancel_hook.token();
        if cancel_token.is_cancelled() {
            return Err(crate::protocol::fail(
                ErrorCode::Cancelled,
                "Canceled by user",
            ));
        }

        crate::local_fs::filesystem_safety::validate_write_destination(dest_dir).await?;
        crate::local_fs::filesystem_safety::ensure_path_no_reparse_points_now(dest_dir)?;

        // Scan the remote tree first so the Transfers row shows the real
        // folder total and the current file inside it. Enforce the same
        // depth and entry budgets as `recursive_transfer::scan`.
        let remote_dir = ctx.file.remote_path.clone();
        let local_dir = dest_dir.to_path_buf();
        let scanned = Arc::new(Mutex::new((
            Vec::<PathBuf>::new(),
            Vec::<PlannedFile>::new(),
        )));
        let scanned_out = scanned.clone();
        let scan_task: TaskFn = Box::new(move |backend| {
            Box::pin(async move {
                const MAX_DEPTH: usize = 40;
                const MAX_ENTRIES: usize = 100_000;
                let mut dirs = vec![local_dir.clone()];
                let mut files = Vec::new();
                let mut queue = VecDeque::from([(remote_dir, String::new(), local_dir, 0usize)]);
                while let Some((rem, rel, loc, depth)) = queue.pop_front() {
                    if depth > MAX_DEPTH {
                        bail!("recursive depth exceeds budget");
                    }
                    let items = backend.list_for_recursive(&rem).await?;
                    for item in items {
                        if item.name == "."
                            || item.name == ".."
                            || item.name.contains('/')
                            || item.name.contains('\\')
                            || item.name.contains('\0')
                        {
                            continue;
                        }
                        if !item.is_directory && crate::transfer::is_artifact_name(&item.name) {
                            continue;
                        }
                        if dirs.len() + files.len() >= MAX_ENTRIES {
                            bail!("recursive entry count exceeds budget");
                        }
                        let child_rem = format!("{}/{}", rem.trim_end_matches('/'), item.name);
                        let child_rel = if rel.is_empty() {
                            item.name.clone()
                        } else {
                            format!("{rel}/{}", item.name)
                        };
                        let child_loc = loc.join(&item.name);
                        if item.is_directory {
                            dirs.push(child_loc.clone());
                            queue.push_back((child_rem, child_rel, child_loc, depth + 1));
                        } else {
                            files.push(PlannedFile {
                                remote_path: child_rem,
                                rel_path: child_rel,
                                local_path: child_loc,
                                size: item.size,
                            });
                        }
                    }
                }
                *scanned_out.lock().unwrap() = (dirs, files);
                Ok(())
            })
        });

        let scan_id = format!("{transfer_id}:scan");
        let scan_fut = ctx.pool.run_unmetered(scan_id.clone(), scan_task);
        tokio::pin!(scan_fut);
        let scan_outcome = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => {
                ctx.pool.cancel(&scan_id);
                let _ = scan_fut.await;
                Err(crate::protocol::fail(ErrorCode::Cancelled, "Canceled by user"))
            }
            res = &mut scan_fut => res,
        };
        scan_outcome?;

        let (dirs, files) = std::mem::take(&mut *scanned.lock().unwrap());
        let total_bytes: u64 = files
            .iter()
            .fold(0u64, |acc, file| acc.saturating_add(file.size));
        let total_files = files.len() as u64;
        let progress = Arc::new(Mutex::new(DirectoryProgress::new(total_bytes)));
        progress
            .lock()
            .unwrap()
            .emit(&ctx.reporter, transfer_id, None);

        for dir in dirs {
            if cancel_token.is_cancelled() {
                return Err(crate::protocol::fail(
                    ErrorCode::Cancelled,
                    "Canceled by user",
                ));
            }
            let _mutation = crate::local_fs::mutations::guard().read().await;
            crate::local_fs::filesystem_safety::validate_write_destination(&dir).await?;
            tokio::fs::create_dir_all(&dir).await?;
            crate::local_fs::filesystem_safety::ensure_path_no_reparse_points_now(&dir)?;
            // Quarantine folders as well as files so dragged `.app` bundles stay marked.
            crate::local_fs::provenance::mark_quarantine(&dir);
        }

        let stage = Arc::new(HiddenDragStage::create(dest_dir).await?);
        let max_concurrency = ctx.pool.max_concurrency();
        let mut pending = files.into_iter().enumerate();
        let mut tasks = tokio::task::JoinSet::new();
        let mut active_ids = HashSet::<String>::new();
        let mut first_error: Option<anyhow::Error> = None;
        let mut cancelling = false;

        let spawn_next = |pending: &mut std::iter::Enumerate<std::vec::IntoIter<PlannedFile>>,
                          tasks: &mut tokio::task::JoinSet<(String, Result<()>)>,
                          active_ids: &mut HashSet<String>| {
            let Some((index, planned)) = pending.next() else {
                return false;
            };
            let child_id = format!("{transfer_id}:file:{index}");
            active_ids.insert(child_id.clone());

            let pool = ctx.pool.clone();
            let reporter = ctx.reporter.clone();
            let origin_base = ctx.origin_base.clone();
            let parent_id = transfer_id.to_string();
            let progress = progress.clone();
            let stage = stage.clone();
            let cancel_token = cancel_token.clone();

            tasks.spawn(async move {
                let file_info = FolderFile {
                    number: (index + 1) as u64,
                    count: total_files,
                    path: planned.rel_path.clone(),
                };
                progress
                    .lock()
                    .unwrap()
                    .emit(&reporter, &parent_id, Some(file_info.clone()));

                // Use a short numeric staging name so long APFS filenames do not
                // overflow NAME_MAX when `.ftpeach-resume.json` is appended.
                let staged_path = stage.file_path(index.to_string());
                let prog_for_sink = progress.clone();
                let rep_for_sink = reporter.clone();
                let id_for_sink = parent_id.clone();
                let info_for_sink = file_info.clone();
                let sink = Arc::new(move |info: ProgressInfo| {
                    if let ProgressInfo::Progress { bytes, .. } = info {
                        prog_for_sink.lock().unwrap().on_file_progress(
                            index,
                            bytes,
                            &rep_for_sink,
                            &id_for_sink,
                            info_for_sink.clone(),
                        );
                    }
                });

                let remote_path = planned.remote_path.clone();
                let target = staged_path.clone();
                let task: TaskFn = Box::new(move |backend| {
                    Box::pin(
                        async move { backend.download(&remote_path, &target, false, sink).await },
                    )
                });

                let outcome = async {
                    pool.run(child_id.clone(), task).await?;
                    if cancel_token.is_cancelled() {
                        return Err(crate::protocol::fail(
                            ErrorCode::Cancelled,
                            "Canceled by user",
                        ));
                    }
                    let origin = crate::local_fs::provenance::Origin::for_url(
                        &origin_base,
                        &planned.remote_path,
                    );
                    crate::local_fs::provenance::mark(&staged_path, &origin);
                    {
                        let _mutation = crate::local_fs::mutations::guard().read().await;
                        crate::local_fs::filesystem_safety::ensure_path_no_reparse_points_now(
                            &planned.local_path,
                        )?;
                        crate::protocol::transfer_file::rename_no_replace(
                            &staged_path,
                            &planned.local_path,
                        )
                        .await?;
                    }
                    let actual_size = tokio::fs::metadata(&planned.local_path)
                        .await
                        .map(|m| m.len())
                        .unwrap_or(planned.size);
                    progress.lock().unwrap().on_file_done(
                        index,
                        actual_size,
                        &reporter,
                        &parent_id,
                        file_info,
                    );
                    Ok(())
                }
                .await;

                (child_id, outcome)
            });
            true
        };

        while tasks.len() < max_concurrency && spawn_next(&mut pending, &mut tasks, &mut active_ids)
        {
        }

        while !tasks.is_empty() {
            let joined = if cancelling {
                tasks.join_next().await
            } else {
                tokio::select! {
                    biased;
                    _ = cancel_token.cancelled() => {
                        cancelling = true;
                        for id in &active_ids {
                            ctx.pool.cancel(id);
                        }
                        continue;
                    }
                    joined = tasks.join_next() => joined,
                }
            };
            let Some(joined) = joined else {
                break;
            };
            match joined {
                Ok((child_id, Ok(()))) => {
                    active_ids.remove(&child_id);
                    if !cancelling {
                        spawn_next(&mut pending, &mut tasks, &mut active_ids);
                    }
                }
                Ok((child_id, Err(err))) => {
                    active_ids.remove(&child_id);
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                    if !cancelling {
                        cancelling = true;
                        for id in &active_ids {
                            ctx.pool.cancel(id);
                        }
                    }
                }
                Err(join_err) => {
                    if first_error.is_none() {
                        first_error = Some(anyhow::anyhow!(join_err));
                    }
                    if !cancelling {
                        cancelling = true;
                        for id in &active_ids {
                            ctx.pool.cancel(id);
                        }
                    }
                }
            }
        }

        // All child tasks have exited, so `stage` is uniquely owned and its
        // hidden directory can be removed without racing active writers.
        drop(stage);

        if cancel_token.is_cancelled() {
            return Err(crate::protocol::fail(
                ErrorCode::Cancelled,
                "Canceled by user",
            ));
        }
        if let Some(err) = first_error {
            return Err(err);
        }

        Ok(progress.lock().unwrap().finish())
    }

    fn ensure_classes_registered() {
        REGISTER_CLASSES.call_once(|| {
            unsafe {
                let super_cls = objc_getClass(c"NSObject".as_ptr());
                if super_cls.is_null() {
                    return;
                }
                let sel_dealloc = sel_registerName(c"dealloc".as_ptr());

                // Register FTPeachDragSource
                let source_name = c"FTPeachDragSource";
                let drag_source_cls = objc_allocateClassPair(super_cls, source_name.as_ptr(), 0);
                if !drag_source_cls.is_null() {
                    let sel_mask = sel_registerName(
                        c"draggingSession:sourceOperationMaskForDraggingContext:".as_ptr(),
                    );
                    class_addMethod(
                        drag_source_cls,
                        sel_mask,
                        drag_source_mask as *const (),
                        c"Q@:@q".as_ptr(),
                    );

                    class_addMethod(
                        drag_source_cls,
                        sel_registerName(c"draggingSession:movedToPoint:".as_ptr()),
                        drag_source_moved as *const (),
                        c"v@:@{CGPoint=dd}".as_ptr(),
                    );
                    let sel_ended =
                        sel_registerName(c"draggingSession:endedAtPoint:operation:".as_ptr());
                    class_addMethod(
                        drag_source_cls,
                        sel_ended,
                        drag_source_ended as *const (),
                        c"v@:@{CGPoint=dd}Q".as_ptr(),
                    );
                    class_addMethod(
                        drag_source_cls,
                        sel_dealloc,
                        drag_source_dealloc as *const (),
                        c"v@:".as_ptr(),
                    );

                    objc_registerClassPair(drag_source_cls);
                }

                // Register FTPeachFilePromiseDelegate
                let delegate_name = c"FTPeachFilePromiseDelegate";
                let delegate_cls = objc_allocateClassPair(super_cls, delegate_name.as_ptr(), 0);
                if !delegate_cls.is_null() {
                    let sel_file_name =
                        sel_registerName(c"filePromiseProvider:fileNameForType:".as_ptr());
                    class_addMethod(
                        delegate_cls,
                        sel_file_name,
                        promise_file_name as *const (),
                        c"@@:@@".as_ptr(),
                    );

                    let sel_write = sel_registerName(
                        c"filePromiseProvider:writePromiseToURL:completionHandler:".as_ptr(),
                    );
                    class_addMethod(
                        delegate_cls,
                        sel_write,
                        promise_write as *const (),
                        c"v@:@@@?".as_ptr(),
                    );
                    class_addMethod(
                        delegate_cls,
                        sel_dealloc,
                        promise_delegate_dealloc as *const (),
                        c"v@:".as_ptr(),
                    );

                    objc_registerClassPair(delegate_cls);
                }
            }
        });
    }

    unsafe fn push_dragging_item(items_array: *const c_void, writer: *const c_void) -> Result<()> {
        unsafe {
            let cls_item = objc_getClass(c"NSDraggingItem".as_ptr());
            if cls_item.is_null() {
                bail!("Failed to look up NSDraggingItem");
            }
            let msg_send_0: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_send_1: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                *const c_void,
            ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
            let msg_send_add: unsafe extern "C" fn(*const c_void, *const c_void, *const c_void) =
                std::mem::transmute(objc_msgSend as *const ());

            let item = ObjcOwned(msg_send_1(
                msg_send_0(cls_item, sel_registerName(c"alloc".as_ptr())),
                sel_registerName(c"initWithPasteboardWriter:".as_ptr()),
                writer,
            ));
            if item.as_ptr().is_null() {
                bail!("Failed to allocate NSDraggingItem");
            }
            msg_send_add(
                items_array,
                sel_registerName(c"addObject:".as_ptr()),
                item.as_ptr(),
            );
            Ok(())
        }
    }

    async fn run_drag_session<F>(
        window: Window,
        label: &'static str,
        populate_items: F,
    ) -> Result<()>
    where
        F: FnOnce(*const c_void) -> Result<Vec<&'static str>> + Send + 'static,
    {
        ensure_classes_registered();
        let (tx, rx) = oneshot::channel();
        let context = Arc::new(DragSourceContext {
            sender: Mutex::new(Some(tx)),
            window: Some(window.clone()),
        });

        let context_for_drag = context.clone();
        window.run_on_main_thread(move || {
            let res = (|| -> Result<()> {
                unsafe {
                    let cls_source = objc_getClass(c"FTPeachDragSource".as_ptr());
                    let cls_array = objc_getClass(c"NSMutableArray".as_ptr());
                    let cls_app = objc_getClass(c"NSApplication".as_ptr());
                    if cls_source.is_null() || cls_array.is_null() || cls_app.is_null() {
                        bail!("Failed to look up AppKit classes for {label}");
                    }

                    let msg_send_0: unsafe extern "C" fn(
                        *const c_void,
                        *const c_void,
                    ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());

                    // Instantiate FTPeachDragSource; transfer one strong Arc ref
                    // released by `drag_source_dealloc` once AppKit releases `source`.
                    let source = ObjcOwned(msg_send_0(
                        msg_send_0(cls_source, sel_registerName(c"alloc".as_ptr())),
                        sel_registerName(c"init".as_ptr()),
                    ));
                    if source.as_ptr().is_null() {
                        bail!("Failed to allocate FTPeachDragSource");
                    }
                    objc_setAssociatedObject(
                        source.as_ptr(),
                        &DRAG_SOURCE_KEY as *const _ as *const c_void,
                        Arc::into_raw(context_for_drag.clone()) as *const c_void,
                        OBJC_ASSOCIATION_ASSIGN,
                    );

                    let items_array = msg_send_0(cls_array, sel_registerName(c"array".as_ptr()));
                    let image_types = populate_items(items_array)?;

                    let app = msg_send_0(cls_app, sel_registerName(c"sharedApplication".as_ptr()));
                    let current_event = msg_send_0(app, sel_registerName(c"currentEvent".as_ptr()));
                    let key_window = msg_send_0(app, sel_registerName(c"keyWindow".as_ptr()));
                    if key_window.is_null() {
                        bail!("No key window available for {label}");
                    }

                    let view = msg_send_0(key_window, sel_registerName(c"contentView".as_ptr()));
                    if view.is_null() {
                        bail!("No contentView available for {label}");
                    }

                    prepare_drag_images(items_array, view, current_event, &image_types)?;

                    let sel_begin_drag =
                        sel_registerName(c"beginDraggingSessionWithItems:event:source:".as_ptr());
                    let msg_send_begin_drag: unsafe extern "C" fn(
                        *const c_void,
                        *const c_void,
                        *const c_void,
                        *const c_void,
                        *const c_void,
                    )
                        -> *const c_void = std::mem::transmute(objc_msgSend as *const ());

                    let session = msg_send_begin_drag(
                        view,
                        sel_begin_drag,
                        items_array,
                        current_event,
                        source.as_ptr(),
                    );
                    if session.is_null() {
                        bail!("beginDraggingSessionWithItems failed for {label}");
                    }
                    Ok(())
                }
            })();

            context_for_drag.started(res);
        })?;

        rx.await
            .map_err(|_| anyhow::anyhow!("{label} channel closed"))?
    }

    pub async fn start_drag(
        window: Window,
        reporter: TransferReporter,
        pool: TransferPool,
        files: Vec<DragOutFile>,
        origin_base: String,
    ) -> Result<()> {
        run_drag_session(window, "drag session", move |items_array| unsafe {
            let cls_delegate = objc_getClass(c"FTPeachFilePromiseDelegate".as_ptr());
            let cls_provider = objc_getClass(c"NSFilePromiseProvider".as_ptr());
            if cls_delegate.is_null() || cls_provider.is_null() {
                bail!("Failed to look up AppKit file promise classes");
            }

            let msg_send_0: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let msg_send_init_provider: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                *const c_void,
                *const c_void,
            ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
            let sel_alloc = sel_registerName(c"alloc".as_ptr());
            let sel_init = sel_registerName(c"init".as_ptr());
            let sel_init_provider = sel_registerName(c"initWithFileType:delegate:".as_ptr());

            let batch = PromiseBatch::new(reporter.clone());
            let image_types: Vec<_> = files
                .iter()
                .map(|file| uti_for_file(&file.name, file.is_directory))
                .collect();
            for file in files {
                let delegate = ObjcOwned(msg_send_0(msg_send_0(cls_delegate, sel_alloc), sel_init));
                if delegate.as_ptr().is_null() {
                    bail!("Failed to allocate FTPeachFilePromiseDelegate");
                }
                let promise_ctx = PromiseContext::new(
                    file.clone(),
                    reporter.clone(),
                    pool.clone(),
                    origin_base.clone(),
                    batch.clone(),
                );
                objc_setAssociatedObject(
                    delegate.as_ptr(),
                    &PROMISE_CONTEXT_KEY as *const _ as *const c_void,
                    Arc::into_raw(promise_ctx) as *const c_void,
                    OBJC_ASSOCIATION_ASSIGN,
                );

                let uti = uti_for_file(&file.name, file.is_directory);
                let uti_cf = cf_string(uti).context("failed to allocate UTI string")?;

                let provider = ObjcOwned(msg_send_init_provider(
                    msg_send_0(cls_provider, sel_alloc),
                    sel_init_provider,
                    uti_cf.0,
                    delegate.as_ptr(),
                ));
                if provider.as_ptr().is_null() {
                    bail!("Failed to allocate NSFilePromiseProvider");
                }
                // `NSFilePromiseProvider.delegate` is weak in AppKit; retain
                // the delegate on the provider until AppKit releases it.
                objc_setAssociatedObject(
                    provider.as_ptr(),
                    &PROMISE_DELEGATE_KEY as *const _ as *const c_void,
                    delegate.as_ptr(),
                    OBJC_ASSOCIATION_RETAIN,
                );

                push_dragging_item(items_array, provider.as_ptr())?;
            }
            Ok(image_types)
        })
        .await
    }

    pub async fn start_local_drag(window: Window, paths: Vec<String>) -> Result<()> {
        run_drag_session(window, "local drag session", move |items_array| unsafe {
            let cls_url = objc_getClass(c"NSURL".as_ptr());
            if cls_url.is_null() {
                bail!("Failed to look up NSURL for local drag");
            }

            let sel_file_url = sel_registerName(c"fileURLWithPath:".as_ptr());
            let msg_send_file_url: unsafe extern "C" fn(
                *const c_void,
                *const c_void,
                *const c_void,
            ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());

            let image_types: Vec<_> = paths
                .iter()
                .map(|path| uti_for_file(path, std::path::Path::new(path).is_dir()))
                .collect();
            for path in paths {
                let path_cf = cf_string(&path).context("failed to allocate path string")?;
                let ns_url = msg_send_file_url(cls_url, sel_file_url, path_cf.0);
                if ns_url.is_null() {
                    continue;
                }
                push_dragging_item(items_array, ns_url)?;
            }
            Ok(image_types)
        })
        .await
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::application::memory_backend::{MemoryBackend, Remote};
        use crate::protocol::{EntryInfo, transfer_file};
        use crate::transfer::paused_downloads;
        use crate::transfer::transfer_pool::{BoxBackend, PoolSize};
        use crate::transfer::upload_staging;
        use std::sync::atomic::Ordering;

        fn mock_pool(remote: Arc<Remote>) -> TransferPool {
            TransferPool::new(
                Arc::new(move || {
                    let remote = remote.clone();
                    Box::pin(async move {
                        let backend: BoxBackend =
                            Box::new(MemoryBackend::over_server(remote, "test"));
                        Ok(backend)
                    })
                }),
                PoolSize::Fixed(1),
            )
        }

        fn assert_started_and_error(
            started: &Mutex<Vec<crate::native_drag::report::DragOutStartedPayload>>,
            progress: &Mutex<Vec<crate::transfer::progress::TransferProgressPayload>>,
            expected_dest: &Path,
            expected_dir: bool,
            expected_error_kind: &str,
        ) {
            let started_events = started.lock().unwrap();
            assert_eq!(started_events.len(), 1);
            assert_eq!(started_events[0].is_directory, expected_dir);
            assert_eq!(
                started_events[0].local_target.as_deref(),
                Some(expected_dest.to_string_lossy().as_ref())
            );
            let progress_events = progress.lock().unwrap();
            let error_event = progress_events
                .iter()
                .find(|event| event.status == "error")
                .expect("error progress event emitted");
            assert_eq!(error_event.error_code, Some(expected_error_kind));
        }

        fn ns_string_to_rust(ns_str: *const c_void) -> String {
            assert!(!ns_str.is_null());
            unsafe {
                let utf8: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_char =
                    std::mem::transmute(objc_msgSend as *const ());
                let ptr = utf8(ns_str, sel_registerName(c"UTF8String".as_ptr()));
                assert!(!ptr.is_null());
                CStr::from_ptr(ptr).to_string_lossy().into_owned()
            }
        }

        #[test]
        fn ns_error_helpers_build_expected_domains_and_codes() {
            unsafe {
                let send_obj: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let send_code: unsafe extern "C" fn(*const c_void, *const c_void) -> isize =
                    std::mem::transmute(objc_msgSend as *const ());
                let sel_domain = sel_registerName(c"domain".as_ptr());
                let sel_code = sel_registerName(c"code".as_ptr());

                let cancelled = create_ns_cancelled_error();
                assert!(!cancelled.as_ptr().is_null());
                assert_eq!(
                    ns_string_to_rust(send_obj(cancelled.as_ptr(), sel_domain)),
                    "NSCocoaErrorDomain"
                );
                assert_eq!(
                    send_code(cancelled.as_ptr(), sel_code),
                    NS_USER_CANCELLED_ERROR
                );

                let generic = create_ns_error("download failed");
                assert!(!generic.as_ptr().is_null());
                assert_eq!(
                    ns_string_to_rust(send_obj(generic.as_ptr(), sel_domain)),
                    "com.smooveemaan.ftpeach"
                );
                assert_eq!(send_code(generic.as_ptr(), sel_code), 1);
            }
        }

        #[tokio::test]
        async fn single_file_drag_out_preserves_real_error_code_and_cleans_stage() {
            for (code, expected_kind) in [
                (ErrorCode::ConnectionLost, "connectionLost"),
                (ErrorCode::PermissionDenied, "serverError"),
            ] {
                let root = std::env::temp_dir()
                    .join(format!("ftpeach-macos-drag-err-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir_all(&root).unwrap();
                let dest = root.join("archive.zip");
                let (reporter, started, progress) =
                    TransferReporter::recording_for_tests("conn-1", "sftp");
                let remote = Arc::new(Remote {
                    fail_download: Mutex::new(Some((code, "simulated failure"))),
                    ..Default::default()
                });
                let pool = mock_pool(remote);
                let batch = PromiseBatch::new(reporter.clone());
                let ctx = PromiseContext::new(
                    DragOutFile {
                        remote_path: "/remote/archive.zip".into(),
                        name: "archive.zip".into(),
                        is_directory: false,
                        size: Some(4096),
                    },
                    reporter,
                    pool.clone(),
                    "sftp://example.test".into(),
                    batch,
                );

                let err = perform_promise_download(ctx, dest.clone())
                    .await
                    .unwrap_err();
                assert_eq!(CommandError::from_anyhow(&err).code, code);
                assert_started_and_error(&started, &progress, &dest, false, expected_kind);
                assert_eq!(
                    std::fs::read_dir(&root).unwrap().count(),
                    0,
                    "hidden stage must be removed with zero leftover files on failure"
                );
                pool.destroy().await;
                std::fs::remove_dir_all(&root).unwrap();
            }
        }

        #[tokio::test]
        async fn single_file_drag_out_pause_preserves_partial_and_stop_discards_it() {
            for pause in [true, false] {
                let root = std::env::temp_dir()
                    .join(format!("ftpeach-macos-drag-pause-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir_all(&root).unwrap();
                let dest = root.join("video.mp4");
                let (reporter, started, _) =
                    TransferReporter::recording_for_tests("conn-1", "sftp");
                let remote = Arc::new(Remote {
                    stall: true,
                    ..Default::default()
                });
                let pool = mock_pool(remote.clone());
                let batch = PromiseBatch::new(reporter.clone());
                let ctx = PromiseContext::new(
                    DragOutFile {
                        remote_path: "/remote/video.mp4".into(),
                        name: "video.mp4".into(),
                        is_directory: false,
                        size: Some(1024),
                    },
                    reporter,
                    pool.clone(),
                    "sftp://example.test".into(),
                    batch,
                );

                let dest_for_task = dest.clone();
                let handle =
                    tokio::spawn(async move { perform_promise_download(ctx, dest_for_task).await });
                tokio::time::timeout(std::time::Duration::from_secs(2), remote.writing.notified())
                    .await
                    .unwrap();

                let transfer_id = started.lock().unwrap()[0].id.clone();
                if pause {
                    upload_staging::mark_paused(&transfer_id);
                }
                pool.cancel(&transfer_id);

                let err = tokio::time::timeout(std::time::Duration::from_secs(2), handle)
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap_err();
                assert_eq!(CommandError::from_anyhow(&err).code, ErrorCode::Cancelled);

                if pause {
                    let retained = transfer_file::retained_paths(&dest);
                    assert_eq!(
                        retained.len(),
                        2,
                        "pause must preserve both .part and resume sidecar beside dest_path"
                    );
                    assert!(retained.iter().all(|p| p.exists()));
                    assert!(
                        std::fs::read_dir(&root)
                            .unwrap()
                            .filter_map(Result::ok)
                            .all(|e| !e
                                .file_name()
                                .to_string_lossy()
                                .starts_with(".ftpeach-drag-")),
                        "hidden staging directory must be removed after moving partial out"
                    );

                    // Stopping the paused transfer later discards both files cleanly.
                    let (kept_dest, _) = paused_downloads::stop(&transfer_id);
                    assert_eq!(kept_dest.as_deref(), Some(dest.as_path()));
                    transfer_file::discard(&dest).await;
                    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
                } else {
                    assert!(transfer_file::retained_paths(&dest).is_empty());
                    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
                }

                pool.destroy().await;
                std::fs::remove_dir_all(&root).unwrap();
            }
        }

        #[tokio::test]
        async fn directory_drag_out_preserves_error_code_and_cleans_stage() {
            let root = std::env::temp_dir()
                .join(format!("ftpeach-macos-drag-dir-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let dest_dir = root.join("Photos");
            let (reporter, started, progress) =
                TransferReporter::recording_for_tests("conn-1", "sftp");
            let remote = Arc::new(Remote {
                entries: Mutex::new(vec![EntryInfo {
                    name: "shot.jpg".into(),
                    is_directory: false,
                    size: 512,
                    modified_at: None,
                    permissions: None,
                    owner: None,
                    group: None,
                }]),
                fail_download: Mutex::new(Some((ErrorCode::PermissionDenied, "access denied"))),
                ..Default::default()
            });
            let pool = mock_pool(remote);
            let batch = PromiseBatch::new(reporter.clone());
            let ctx = PromiseContext::new(
                DragOutFile {
                    remote_path: "/remote/Photos".into(),
                    name: "Photos".into(),
                    is_directory: true,
                    size: None,
                },
                reporter,
                pool.clone(),
                "sftp://example.test".into(),
                batch,
            );

            let err = perform_promise_download(ctx, dest_dir.clone())
                .await
                .unwrap_err();
            assert_eq!(
                CommandError::from_anyhow(&err).code,
                ErrorCode::PermissionDenied
            );
            assert_started_and_error(&started, &progress, &dest_dir, true, "serverError");
            assert!(
                std::fs::read_dir(&dest_dir)
                    .unwrap()
                    .filter_map(Result::ok)
                    .all(|e| !e
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".ftpeach-drag-")),
                "hidden staging directory inside dest_dir must be removed on failure"
            );
            pool.destroy().await;
            std::fs::remove_dir_all(&root).unwrap();
        }

        struct ParallelDragState {
            entries: Vec<EntryInfo>,
            listings: std::collections::HashMap<String, Vec<EntryInfo>>,
            files: std::collections::HashMap<String, Vec<u8>>,
            barrier: Option<Arc<tokio::sync::Barrier>>,
            stall: bool,
            active_downloads: std::sync::atomic::AtomicUsize,
            max_concurrent: std::sync::atomic::AtomicUsize,
            two_active: tokio::sync::Notify,
        }

        struct ParallelDragBackend {
            state: Arc<ParallelDragState>,
            connected: bool,
        }

        #[async_trait::async_trait]
        impl crate::protocol::ProtocolBackend for ParallelDragBackend {
            async fn connect(
                &mut self,
                _: &crate::protocol::config::ConnectionConfig,
            ) -> crate::protocol::BackendResult<()> {
                Ok(())
            }
            async fn disconnect(&mut self) -> crate::protocol::BackendResult<()> {
                self.connected = false;
                Ok(())
            }
            fn is_connected(&self) -> bool {
                self.connected
            }
            fn server(&self) -> &str {
                "test"
            }
            fn set_log_sink(
                &mut self,
                _: Option<
                    Arc<dyn Fn(crate::protocol::LogText, crate::protocol::LogKind) + Send + Sync>,
                >,
            ) {
            }
            fn log_event(
                &self,
                _: &'static str,
                _: serde_json::Value,
                _: crate::protocol::LogKind,
            ) {
            }
            async fn list(&mut self, path: &str) -> crate::protocol::BackendResult<Vec<EntryInfo>> {
                if let Some(entries) = self.state.listings.get(path) {
                    return Ok(entries.clone());
                }
                Ok(self.state.entries.clone())
            }
            async fn mkdir(&mut self, _: &str) -> crate::protocol::BackendResult<()> {
                unreachable!()
            }
            async fn create_file(&mut self, _: &str) -> crate::protocol::BackendResult<()> {
                unreachable!()
            }
            async fn remove(&mut self, _: &str, _: bool) -> crate::protocol::BackendResult<()> {
                unreachable!()
            }
            async fn rename(&mut self, _: &str, _: &str) -> crate::protocol::BackendResult<()> {
                unreachable!()
            }
            async fn known_size(&mut self, _: &str) -> Option<u64> {
                None
            }
            async fn upload(
                &mut self,
                _: &Path,
                _: &str,
                _: bool,
                _: crate::protocol::ProgressSink,
            ) -> crate::protocol::BackendResult<()> {
                unreachable!()
            }
            async fn download_to_writer(
                &mut self,
                _: &str,
                _: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
            ) -> crate::protocol::BackendResult<()> {
                unreachable!()
            }
            async fn upload_from_reader(
                &mut self,
                _: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
                _: &str,
            ) -> crate::protocol::BackendResult<()> {
                unreachable!()
            }
            async fn download(
                &mut self,
                remote_path: &str,
                local_path: &Path,
                _: bool,
                sink: crate::protocol::ProgressSink,
            ) -> crate::protocol::BackendResult<()> {
                let now = self.state.active_downloads.fetch_add(1, Ordering::SeqCst) + 1;
                self.state.max_concurrent.fetch_max(now, Ordering::SeqCst);
                if now >= 2 {
                    self.state.two_active.notify_waiters();
                }

                struct ActiveGuard(Arc<ParallelDragState>);
                impl Drop for ActiveGuard {
                    fn drop(&mut self) {
                        self.0.active_downloads.fetch_sub(1, Ordering::SeqCst);
                    }
                }
                let _guard = ActiveGuard(self.state.clone());

                if self.state.stall {
                    sink(ProgressInfo::Progress {
                        bytes: 64,
                        total: 512,
                    });
                    std::future::pending::<()>().await;
                }

                if let Some(barrier) = &self.state.barrier
                    && (remote_path.ends_with("/a.bin") || remote_path.ends_with("/b.bin"))
                {
                    tokio::time::timeout(std::time::Duration::from_secs(1), barrier.wait())
                        .await
                        .map_err(|_| anyhow::anyhow!("downloads did not run in parallel"))?;
                }

                let data = self.state.files[remote_path].clone();
                let half = (data.len() / 2) as u64;
                let full = data.len() as u64;
                sink(ProgressInfo::Progress {
                    bytes: half,
                    total: full,
                });
                tokio::fs::write(local_path, &data).await?;
                sink(ProgressInfo::Progress {
                    bytes: full,
                    total: full,
                });
                sink(ProgressInfo::Done);
                Ok(())
            }
        }

        fn parallel_pool(state: Arc<ParallelDragState>, workers: usize) -> TransferPool {
            TransferPool::new(
                Arc::new(move || {
                    let state = state.clone();
                    Box::pin(async move {
                        let backend: BoxBackend = Box::new(ParallelDragBackend {
                            state,
                            connected: true,
                        });
                        Ok(backend)
                    })
                }),
                PoolSize::Fixed(workers),
            )
        }

        #[tokio::test]
        async fn directory_drag_out_downloads_files_in_parallel_with_monotone_progress() {
            let root = std::env::temp_dir()
                .join(format!("ftpeach-macos-drag-par-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let dest_dir = root.join("Bundle");

            let files = std::collections::HashMap::from([
                ("/remote/Bundle/a.bin".into(), vec![b'a'; 128]),
                ("/remote/Bundle/b.bin".into(), vec![b'b'; 256]),
                ("/remote/Bundle/c.bin".into(), vec![b'c'; 64]),
            ]);
            let entries = vec![
                EntryInfo {
                    name: "a.bin".into(),
                    is_directory: false,
                    size: 128,
                    modified_at: None,
                    permissions: None,
                    owner: None,
                    group: None,
                },
                EntryInfo {
                    name: "b.bin".into(),
                    is_directory: false,
                    size: 256,
                    modified_at: None,
                    permissions: None,
                    owner: None,
                    group: None,
                },
                EntryInfo {
                    name: "c.bin".into(),
                    is_directory: false,
                    size: 64,
                    modified_at: None,
                    permissions: None,
                    owner: None,
                    group: None,
                },
            ];
            let state = Arc::new(ParallelDragState {
                entries,
                listings: std::collections::HashMap::new(),
                files,
                barrier: Some(Arc::new(tokio::sync::Barrier::new(2))),
                stall: false,
                active_downloads: std::sync::atomic::AtomicUsize::new(0),
                max_concurrent: std::sync::atomic::AtomicUsize::new(0),
                two_active: tokio::sync::Notify::new(),
            });
            let (reporter, _started, progress) =
                TransferReporter::recording_for_tests("conn-1", "sftp");
            let pool = parallel_pool(state.clone(), 2);
            let batch = PromiseBatch::new(reporter.clone());
            let ctx = PromiseContext::new(
                DragOutFile {
                    remote_path: "/remote/Bundle".into(),
                    name: "Bundle".into(),
                    is_directory: true,
                    size: None,
                },
                reporter,
                pool.clone(),
                "sftp://example.test".into(),
                batch,
            );

            perform_promise_download(ctx, dest_dir.clone())
                .await
                .unwrap();

            assert!(
                state.max_concurrent.load(Ordering::SeqCst) >= 2,
                "directory drag-out must run sibling file downloads concurrently"
            );
            assert_eq!(
                std::fs::read(dest_dir.join("a.bin")).unwrap(),
                vec![b'a'; 128]
            );
            assert_eq!(
                std::fs::read(dest_dir.join("b.bin")).unwrap(),
                vec![b'b'; 256]
            );
            assert_eq!(
                std::fs::read(dest_dir.join("c.bin")).unwrap(),
                vec![b'c'; 64]
            );

            {
                let events = progress.lock().unwrap();
                let mut last_bytes = 0u64;
                for event in events.iter() {
                    if let Some(bytes) = event.bytes {
                        assert!(
                            bytes >= last_bytes,
                            "progress bytes must be monotonically non-decreasing: {bytes} < {last_bytes}"
                        );
                        last_bytes = bytes;
                    }
                }
                let done = events
                    .iter()
                    .find(|event| event.status == "done")
                    .expect("done event emitted");
                assert_eq!(done.bytes, Some(128 + 256 + 64));
                assert_eq!(done.total, Some(128 + 256 + 64));
            }
            assert!(
                std::fs::read_dir(&dest_dir)
                    .unwrap()
                    .filter_map(Result::ok)
                    .all(|e| !e
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".ftpeach-drag-")),
                "hidden staging directory must be removed after completion"
            );

            pool.destroy().await;
            std::fs::remove_dir_all(&root).unwrap();
        }

        #[tokio::test]
        async fn directory_drag_out_cancel_stops_in_flight_parallel_downloads_and_cleans_stage() {
            let root = std::env::temp_dir().join(format!(
                "ftpeach-macos-drag-cancel-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let dest_dir = root.join("Stalled");

            let state = Arc::new(ParallelDragState {
                entries: vec![
                    EntryInfo {
                        name: "a.bin".into(),
                        is_directory: false,
                        size: 512,
                        modified_at: None,
                        permissions: None,
                        owner: None,
                        group: None,
                    },
                    EntryInfo {
                        name: "b.bin".into(),
                        is_directory: false,
                        size: 512,
                        modified_at: None,
                        permissions: None,
                        owner: None,
                        group: None,
                    },
                ],
                listings: std::collections::HashMap::new(),
                files: std::collections::HashMap::new(),
                barrier: None,
                stall: true,
                active_downloads: std::sync::atomic::AtomicUsize::new(0),
                max_concurrent: std::sync::atomic::AtomicUsize::new(0),
                two_active: tokio::sync::Notify::new(),
            });
            let (reporter, started, progress) =
                TransferReporter::recording_for_tests("conn-1", "sftp");
            let pool = parallel_pool(state.clone(), 2);
            let batch = PromiseBatch::new(reporter.clone());
            let ctx = PromiseContext::new(
                DragOutFile {
                    remote_path: "/remote/Stalled".into(),
                    name: "Stalled".into(),
                    is_directory: true,
                    size: None,
                },
                reporter,
                pool.clone(),
                "sftp://example.test".into(),
                batch,
            );

            let notified = state.two_active.notified();
            let dest_for_task = dest_dir.clone();
            let handle =
                tokio::spawn(async move { perform_promise_download(ctx, dest_for_task).await });
            tokio::time::timeout(std::time::Duration::from_secs(2), notified)
                .await
                .expect("two child downloads must start concurrently");

            let transfer_id = started.lock().unwrap()[0].id.clone();
            pool.cancel(&transfer_id);

            let err = tokio::time::timeout(std::time::Duration::from_secs(2), handle)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err();
            assert_eq!(CommandError::from_anyhow(&err).code, ErrorCode::Cancelled);
            assert_started_and_error(&started, &progress, &dest_dir, true, "cancelled");
            assert!(
                std::fs::read_dir(&dest_dir)
                    .unwrap()
                    .filter_map(Result::ok)
                    .all(|e| !e
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".ftpeach-drag-")),
                "hidden staging directory inside dest_dir must be removed on cancel"
            );

            pool.destroy().await;
            std::fs::remove_dir_all(&root).unwrap();
        }

        #[tokio::test]
        async fn single_file_drag_out_does_not_overwrite_existing_destination() {
            let root = std::env::temp_dir().join(format!(
                "ftpeach-macos-drag-noreplace-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let dest = root.join("existing.bin");
            std::fs::write(&dest, b"keep-original").unwrap();

            let state = Arc::new(ParallelDragState {
                entries: Vec::new(),
                listings: std::collections::HashMap::new(),
                files: std::collections::HashMap::from([(
                    "/remote/existing.bin".into(),
                    b"new-payload".to_vec(),
                )]),
                barrier: None,
                stall: false,
                active_downloads: std::sync::atomic::AtomicUsize::new(0),
                max_concurrent: std::sync::atomic::AtomicUsize::new(0),
                two_active: tokio::sync::Notify::new(),
            });
            let (reporter, started, progress) =
                TransferReporter::recording_for_tests("conn-1", "sftp");
            let pool = parallel_pool(state, 1);
            let batch = PromiseBatch::new(reporter.clone());
            let ctx = PromiseContext::new(
                DragOutFile {
                    remote_path: "/remote/existing.bin".into(),
                    name: "existing.bin".into(),
                    is_directory: false,
                    size: Some(11),
                },
                reporter,
                pool.clone(),
                "sftp://example.test".into(),
                batch,
            );

            let err = perform_promise_download(ctx, dest.clone())
                .await
                .unwrap_err();
            assert_eq!(
                CommandError::from_anyhow(&err).code,
                ErrorCode::AlreadyExists
            );
            assert_eq!(std::fs::read(&dest).unwrap(), b"keep-original");
            assert_started_and_error(&started, &progress, &dest, false, "serverError");
            assert!(
                std::fs::read_dir(&root)
                    .unwrap()
                    .filter_map(Result::ok)
                    .all(|e| !e
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".ftpeach-drag-")),
                "hidden staging directory must be removed when destination already exists"
            );

            pool.destroy().await;
            std::fs::remove_dir_all(&root).unwrap();
        }

        fn has_quarantine_xattr(path: &Path) -> bool {
            use std::os::unix::ffi::OsStrExt;
            let raw = CString::new(path.as_os_str().as_bytes()).unwrap();
            let mut value = [0u8; 256];
            let size = unsafe {
                libc::getxattr(
                    raw.as_ptr(),
                    c"com.apple.quarantine".as_ptr(),
                    value.as_mut_ptr().cast(),
                    value.len(),
                    0,
                    libc::XATTR_NOFOLLOW,
                )
            };
            size > 0
        }

        #[tokio::test]
        async fn directory_drag_out_quarantines_folders_and_handles_long_filenames() {
            let root = std::env::temp_dir().join(format!(
                "ftpeach-macos-drag-quarantine-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let dest_dir = root.join("Demo.app");
            let long_name = format!("{}.bin", "a".repeat(241));
            let remote_file = format!("/remote/Demo.app/Contents/{long_name}");

            let state = Arc::new(ParallelDragState {
                entries: Vec::new(),
                listings: std::collections::HashMap::from([
                    (
                        "/remote/Demo.app".into(),
                        vec![EntryInfo {
                            name: "Contents".into(),
                            is_directory: true,
                            size: 0,
                            modified_at: None,
                            permissions: None,
                            owner: None,
                            group: None,
                        }],
                    ),
                    (
                        "/remote/Demo.app/Contents".into(),
                        vec![EntryInfo {
                            name: long_name.clone(),
                            is_directory: false,
                            size: 12,
                            modified_at: None,
                            permissions: None,
                            owner: None,
                            group: None,
                        }],
                    ),
                ]),
                files: std::collections::HashMap::from([(remote_file, b"bundle-bytes".to_vec())]),
                barrier: None,
                stall: false,
                active_downloads: std::sync::atomic::AtomicUsize::new(0),
                max_concurrent: std::sync::atomic::AtomicUsize::new(0),
                two_active: tokio::sync::Notify::new(),
            });
            let (reporter, _started, _progress) =
                TransferReporter::recording_for_tests("conn-1", "sftp");
            let pool = parallel_pool(state, 2);
            let batch = PromiseBatch::new(reporter.clone());
            let ctx = PromiseContext::new(
                DragOutFile {
                    remote_path: "/remote/Demo.app".into(),
                    name: "Demo.app".into(),
                    is_directory: true,
                    size: None,
                },
                reporter,
                pool.clone(),
                "sftp://example.test".into(),
                batch,
            );

            perform_promise_download(ctx, dest_dir.clone())
                .await
                .unwrap();

            let contents_dir = dest_dir.join("Contents");
            let downloaded = contents_dir.join(&long_name);
            assert_eq!(std::fs::read(&downloaded).unwrap(), b"bundle-bytes");
            assert!(
                has_quarantine_xattr(&dest_dir),
                "dragged bundle root directory must carry com.apple.quarantine"
            );
            assert!(
                has_quarantine_xattr(&contents_dir),
                "nested directory must carry com.apple.quarantine"
            );
            assert!(
                has_quarantine_xattr(&downloaded),
                "downloaded file must carry com.apple.quarantine"
            );

            pool.destroy().await;
            std::fs::remove_dir_all(&root).unwrap();
        }

        #[tokio::test]
        async fn drag_out_refuses_symlink_destinations_without_writing_through_them() {
            let root = std::env::temp_dir().join(format!(
                "ftpeach-macos-drag-symlink-{}",
                uuid::Uuid::new_v4()
            ));
            let outside = root.join("outside");
            std::fs::create_dir_all(&outside).unwrap();

            // Directory drag-out with a symlinked subdirectory inside destination.
            let dest_dir = root.join("Bundle");
            std::fs::create_dir_all(&dest_dir).unwrap();
            std::os::unix::fs::symlink(&outside, dest_dir.join("sub")).unwrap();

            let dir_state = Arc::new(ParallelDragState {
                entries: Vec::new(),
                listings: std::collections::HashMap::from([
                    (
                        "/remote/Bundle".into(),
                        vec![EntryInfo {
                            name: "sub".into(),
                            is_directory: true,
                            size: 0,
                            modified_at: None,
                            permissions: None,
                            owner: None,
                            group: None,
                        }],
                    ),
                    (
                        "/remote/Bundle/sub".into(),
                        vec![EntryInfo {
                            name: "secret.txt".into(),
                            is_directory: false,
                            size: 5,
                            modified_at: None,
                            permissions: None,
                            owner: None,
                            group: None,
                        }],
                    ),
                ]),
                files: std::collections::HashMap::from([(
                    "/remote/Bundle/sub/secret.txt".into(),
                    b"owned".to_vec(),
                )]),
                barrier: None,
                stall: false,
                active_downloads: std::sync::atomic::AtomicUsize::new(0),
                max_concurrent: std::sync::atomic::AtomicUsize::new(0),
                two_active: tokio::sync::Notify::new(),
            });
            let (reporter, started, progress) =
                TransferReporter::recording_for_tests("conn-1", "sftp");
            let pool = parallel_pool(dir_state, 1);
            let batch = PromiseBatch::new(reporter.clone());
            let ctx = PromiseContext::new(
                DragOutFile {
                    remote_path: "/remote/Bundle".into(),
                    name: "Bundle".into(),
                    is_directory: true,
                    size: None,
                },
                reporter,
                pool.clone(),
                "sftp://example.test".into(),
                batch,
            );

            let err = perform_promise_download(ctx, dest_dir.clone())
                .await
                .unwrap_err();
            assert_eq!(
                CommandError::from_anyhow(&err).code,
                ErrorCode::LinkNotFollowed
            );
            assert_started_and_error(&started, &progress, &dest_dir, true, "serverError");
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
            pool.destroy().await;

            // Single-file drag-out onto a symlinked path must also refuse and emit an error.
            let linked_file = root.join("link.bin");
            std::os::unix::fs::symlink(outside.join("escaped.bin"), &linked_file).unwrap();
            let file_state = Arc::new(ParallelDragState {
                entries: Vec::new(),
                listings: std::collections::HashMap::new(),
                files: std::collections::HashMap::from([(
                    "/remote/link.bin".into(),
                    b"owned".to_vec(),
                )]),
                barrier: None,
                stall: false,
                active_downloads: std::sync::atomic::AtomicUsize::new(0),
                max_concurrent: std::sync::atomic::AtomicUsize::new(0),
                two_active: tokio::sync::Notify::new(),
            });
            let (reporter, started, progress) =
                TransferReporter::recording_for_tests("conn-1", "sftp");
            let pool = parallel_pool(file_state, 1);
            let batch = PromiseBatch::new(reporter.clone());
            let ctx = PromiseContext::new(
                DragOutFile {
                    remote_path: "/remote/link.bin".into(),
                    name: "link.bin".into(),
                    is_directory: false,
                    size: Some(5),
                },
                reporter,
                pool.clone(),
                "sftp://example.test".into(),
                batch,
            );

            let err = perform_promise_download(ctx, linked_file.clone())
                .await
                .unwrap_err();
            assert_eq!(
                CommandError::from_anyhow(&err).code,
                ErrorCode::LinkNotFollowed
            );
            assert_started_and_error(&started, &progress, &linked_file, false, "serverError");
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);

            pool.destroy().await;
            std::fs::remove_dir_all(&root).unwrap();
        }

        #[test]
        fn starting_a_drag_keeps_the_result_pending_until_completion_or_error() {
            let (sender, mut receiver) = oneshot::channel();
            let context = DragSourceContext {
                sender: Mutex::new(Some(sender)),
                window: None,
            };
            context.started(Ok(()));
            assert!(matches!(
                receiver.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
            context.started(Err(anyhow::anyhow!("drag could not start")));
            assert_eq!(
                receiver.try_recv().unwrap().unwrap_err().to_string(),
                "drag could not start"
            );
        }

        #[test]
        fn drag_source_owns_context_until_dealloc_and_provider_retains_delegate() {
            ensure_classes_registered();
            let (sender, _receiver) = oneshot::channel();
            let context = Arc::new(DragSourceContext {
                sender: Mutex::new(Some(sender)),
                window: None,
            });
            let weak_context = Arc::downgrade(&context);

            unsafe {
                let send: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let init_provider: unsafe extern "C" fn(
                    *const c_void,
                    *const c_void,
                    *const c_void,
                    *const c_void,
                ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
                let sel_alloc = sel_registerName(c"alloc".as_ptr());
                let sel_init = sel_registerName(c"init".as_ptr());

                let source = ObjcOwned(send(
                    send(objc_getClass(c"FTPeachDragSource".as_ptr()), sel_alloc),
                    sel_init,
                ));
                assert!(!source.as_ptr().is_null());
                objc_setAssociatedObject(
                    source.as_ptr(),
                    &DRAG_SOURCE_KEY as *const _ as *const c_void,
                    Arc::into_raw(context) as *const c_void,
                    OBJC_ASSOCIATION_ASSIGN,
                );
                assert!(
                    weak_context.upgrade().is_some(),
                    "drag source retains DragSourceContext after caller drops its Arc"
                );
                drop(source);
                assert!(
                    weak_context.upgrade().is_none(),
                    "drag source dealloc drops owned DragSourceContext"
                );

                // NSFilePromiseProvider.delegate is weak; retaining the delegate
                // as an associated object keeps it alive until provider dealloc.
                let delegate = ObjcOwned(send(
                    send(
                        objc_getClass(c"FTPeachFilePromiseDelegate".as_ptr()),
                        sel_alloc,
                    ),
                    sel_init,
                ));
                assert!(!delegate.as_ptr().is_null());
                let uti = cf_string("public.data").unwrap();
                let provider = ObjcOwned(init_provider(
                    send(objc_getClass(c"NSFilePromiseProvider".as_ptr()), sel_alloc),
                    sel_registerName(c"initWithFileType:delegate:".as_ptr()),
                    uti.0,
                    delegate.as_ptr(),
                ));
                assert!(!provider.as_ptr().is_null());
                objc_setAssociatedObject(
                    provider.as_ptr(),
                    &PROMISE_DELEGATE_KEY as *const _ as *const c_void,
                    delegate.as_ptr(),
                    OBJC_ASSOCIATION_RETAIN,
                );
                let delegate_ptr = delegate.as_ptr();
                drop(delegate);
                let live_delegate = send(provider.as_ptr(), sel_registerName(c"delegate".as_ptr()));
                assert_eq!(live_delegate, delegate_ptr);
                drop(provider);
            }
        }

        #[test]
        fn drag_items_have_visible_images_and_frames_before_the_session_starts() {
            unsafe {
                let send: unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let send_arg: unsafe extern "C" fn(
                    *const c_void,
                    *const c_void,
                    *const c_void,
                ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
                let pool = send(
                    objc_getClass(c"NSAutoreleasePool".as_ptr()),
                    sel_registerName(c"new".as_ptr()),
                );
                let writer = send(
                    objc_getClass(c"NSPasteboardItem".as_ptr()),
                    sel_registerName(c"new".as_ptr()),
                );
                let item = send_arg(
                    send(
                        objc_getClass(c"NSDraggingItem".as_ptr()),
                        sel_registerName(c"alloc".as_ptr()),
                    ),
                    sel_registerName(c"initWithPasteboardWriter:".as_ptr()),
                    writer,
                );
                let items = send_arg(
                    objc_getClass(c"NSArray".as_ptr()),
                    sel_registerName(c"arrayWithObject:".as_ptr()),
                    item,
                );
                let view = send(
                    objc_getClass(c"NSView".as_ptr()),
                    sel_registerName(c"new".as_ptr()),
                );
                let mouse_event: unsafe extern "C" fn(
                    *const c_void,
                    *const c_void,
                    usize,
                    NSPoint,
                    usize,
                    f64,
                    isize,
                    *const c_void,
                    isize,
                    isize,
                    f32,
                ) -> *const c_void = std::mem::transmute(objc_msgSend as *const ());
                let event = mouse_event(
                    objc_getClass(c"NSEvent".as_ptr()),
                    sel_registerName(c"mouseEventWithType:location:modifierFlags:timestamp:windowNumber:context:eventNumber:clickCount:pressure:".as_ptr()),
                    1, NSPoint { x: 80.0, y: 120.0 }, 0, 0.0, 0, std::ptr::null(), 0, 1, 1.0,
                );
                assert!(!event.is_null());
                prepare_drag_images(items, view, event, &[]).unwrap();
                let frame: unsafe extern "C" fn(*const c_void, *const c_void) -> NSRect =
                    std::mem::transmute(objc_msgSend as *const ());
                let frame = frame(item, sel_registerName(c"draggingFrame".as_ptr()));
                assert_eq!((frame.origin.x, frame.origin.y), (80.0, 120.0));
                assert_eq!((frame.size.width, frame.size.height), (32.0, 32.0));
                let components = send(item, sel_registerName(c"imageComponents".as_ptr()));
                let count: unsafe extern "C" fn(*const c_void, *const c_void) -> usize =
                    std::mem::transmute(objc_msgSend as *const ());
                assert_eq!(count(components, sel_registerName(c"count".as_ptr())), 1);
                let component = send(components, sel_registerName(c"firstObject".as_ptr()));
                assert!(!send(component, sel_registerName(c"contents".as_ptr())).is_null());
                assert!(prepare_drag_images(items, view, std::ptr::null(), &[]).is_err());
                let release: unsafe extern "C" fn(*const c_void, *const c_void) =
                    std::mem::transmute(objc_msgSend as *const ());
                for object in [view, item, writer] {
                    release(object, sel_registerName(c"release".as_ptr()));
                }
                release(pool, sel_registerName(c"drain".as_ptr()));
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos_impl::*;

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub async fn start_drag(
    _window: Window,
    _reporter: TransferReporter,
    _pool: TransferPool,
    _files: Vec<DragOutFile>,
    _origin_base: String,
) -> anyhow::Result<()> {
    anyhow::bail!("macOS native drag is not supported on this platform")
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub async fn start_local_drag(_window: Window, _paths: Vec<String>) -> anyhow::Result<()> {
    anyhow::bail!("macOS native drag is not supported on this platform")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_file_extensions_to_expected_macos_utis() {
        assert_eq!(uti_for_file("document.txt", false), "public.plain-text");
        assert_eq!(uti_for_file("notes.MD", false), "public.plain-text");
        assert_eq!(uti_for_file("index.html", false), "public.html");
        assert_eq!(uti_for_file("data.json", false), "public.json");
        assert_eq!(uti_for_file("feed.xml", false), "public.xml");
        assert_eq!(uti_for_file("picture.png", false), "public.png");
        assert_eq!(uti_for_file("photo.JPG", false), "public.jpeg");
        assert_eq!(uti_for_file("animation.gif", false), "com.compuserve.gif");
        assert_eq!(uti_for_file("manual.pdf", false), "com.adobe.pdf");
        assert_eq!(uti_for_file("bundle.zip", false), "public.zip-archive");
        assert_eq!(uti_for_file("archive.tar", false), "public.tar-archive");
        assert_eq!(
            uti_for_file("compressed.gz", false),
            "org.gnu.gnu-zip-archive"
        );
        assert_eq!(uti_for_file("track.mp3", false), "public.mp3");
        assert_eq!(uti_for_file("video.mp4", false), "public.mpeg-4");
        assert_eq!(
            uti_for_file("installer.dmg", false),
            "com.apple.disk-image-udif"
        );
        assert_eq!(uti_for_file("unknown.xyz", false), "public.data");
        assert_eq!(uti_for_file("noextension", false), "public.data");
    }

    #[test]
    fn directory_always_resolves_to_folder_uti() {
        assert_eq!(uti_for_file("Photos", true), "public.folder");
        assert_eq!(uti_for_file("Photos.zip", true), "public.folder");
        assert_eq!(uti_for_file("Docs.pdf", true), "public.folder");
    }

    #[test]
    fn cleans_file_names_safely() {
        assert_eq!(clean_file_name("regular.txt"), "regular.txt");
        assert_eq!(clean_file_name("/var/log/system.log"), "system.log");
        assert_eq!(clean_file_name("folder\\nested\\doc.pdf"), "doc.pdf");
        assert_eq!(clean_file_name(""), "download");
        assert_eq!(clean_file_name("."), "download");
        assert_eq!(clean_file_name(".."), "download");
        assert_eq!(clean_file_name("  spaced.txt  "), "spaced.txt");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn hidden_drag_stage_hides_artifacts_and_cleans_up_on_drop() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-drag-stage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let stage_dir = {
            let stage = HiddenDragStage::create(&root).await.unwrap();
            let staged = stage.file_path("movie.mkv");
            let sidecar = stage.file_path("movie.mkv.ftpeach-resume.json");
            let partial = stage.file_path(".ftpeach-test.part");
            std::fs::write(&staged, b"data").unwrap();
            std::fs::write(&sidecar, b"{}").unwrap();
            std::fs::write(&partial, b"part").unwrap();
            let dir = staged.parent().unwrap().to_path_buf();
            assert!(
                dir.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(".ftpeach-drag-"))
            );
            assert!(dir.exists());
            dir
        };
        assert!(!stage_dir.exists());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
