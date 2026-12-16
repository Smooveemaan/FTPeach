# Frontend performance

## Window resizing

On Windows, WebView2's `ShouldDetectMonitorScaleChanges` is disabled and
`RasterizationScale` is fixed at 1;
page zoom is the native monitor scale times the user's interface-scale preference.
`runtime/window_scale.rs` applies these together on the UI thread at startup, on
preference changes, and on native `ScaleFactorChanged` events. WRY retains ownership
of the bounds in physical pixels. This uses the supported controller API, without
changing Windows settings or passing a browser scale flag. Failed controller updates
attempt to restore the previous rasterization, zoom and detection settings.

The controller-API version passed a [manual resize and monitor-scaling check](manual-checks.md#webview-rasterization-and-monitor-scaling-during-resize):
the white line was absent, black edge artifacts were minimal, and interface size
changed correctly between the external and laptop displays. That run used a
temporary shadowless build. That diagnostic override has been removed;
the production configuration retains the existing frame/shadow. The
[repeat with that frame restored](manual-checks.md#resize-with-the-original-window-frame-restored)
kept the white line absent, but made black edge areas more noticeable. The
remaining black-edge issue is not resolved.
The packaged smoke checks actual controller properties; it cannot detect transient
edge pixels or simulate a physical monitor transition.

On Windows, `runtime/window_resize.rs` sizes the main WebView's native container
in `WM_WINDOWPOSCHANGED`, before forwarding the message to the normal WRY/Tao
handlers. WRY's `WM_SIZE` path updates the WebView2 controller before its container;
the hook brings the container forward without replacing the controller update.
It runs on the window thread, leaves position/focus/z-order alone, skips minimized
windows, and removes its subclass when the parent is destroyed. It applies only
to the main window. It does not synchronize Chromium's presentation with DWM.

`useTruncated` waits for 100 ms without an observed size change before remeasuring
text for fade masks. Mounting and content changes still measure immediately. Cleanup
cancels the pending measurement. This defers cosmetic range measurements while the
window or a column is being resized; it does not delay the layout itself.

`useOverflowFold` keeps the observed width outside React state. It updates state only
when the number of toolbar buttons moved into the overflow menu changes. The observer
stays subscribed across renders and uses the current button widths and order.
The effect on native resize latency still needs manual verification.

`useWindowControls` allows one native maximized-state query at a time. Resize events
received while it runs request a single follow-up read; obsolete responses are not
published, and unmounting drops the pending read.

`usePaneSourceMinWidth` publishes only the minimum width used by the current pane
mode. A disconnected pane does not store the stretching form's full width in React
state. Its minimum still includes the fixed controls and the address field's floor.

## Bundle baseline

Production bundle sizes are measured with `npm run build`. The table below records the
24 August 2026 dialog-splitting measurements, not the current build; gzip sizes are included
for comparison. The current Vite version is recorded in `package-lock.json`.

| Build | Entry JavaScript | Entry gzip |
| --- | ---: | ---: |
| Before dialog splitting | 737.97 kB | 219.61 kB |
| After dialog splitting | 167.44 kB | 49.99 kB |
| After lazy locale loading | 182.78 kB | 53.45 kB |

Settings, Site Manager, About, settings export, and Open With are loaded on demand. In particular,
the Site Manager boundary keeps its DnD dependency graph out of the startup path. The generated
chunks intentionally share common dialog code rather than forcing a manual vendor chunk for each
dependency.

`npm run build` runs `scripts/checks/check-bundle-budget.ts` after Vite. The entry chunk alone is
a few KiB and says nothing about startup: each HTML entrypoint (`index.html` for the main window
and `confirmation.html` for the security confirmation window, listed in `WINDOW_ENTRIES`) pulls in
its static-import closure before the first render. The check follows the Vite manifest from each
entrypoint through its static imports (`staticClosure`), counting each shared chunk and stylesheet
once per window. Everything neither window loads statically is reported as deferred, apart from
the startup figures.

Budgets are `scripts/checks/bundle-baseline.json` plus 10%, raw and gzip alike; any single
JavaScript chunk above 950 KiB also fails. An intended increase updates the baseline in the same
change (`npm run check:bundle-budget -- --write`).

Historical baseline of 24 September 2026 (with the security confirmation measurement updated on
11 October 2026 for shared appearance synchronization and twelve palettes; superseded by
`scripts/checks/bundle-baseline.json`):

| Graph | Raw | Gzip |
| --- | ---: | ---: |
| Main window startup | 768.3 KiB | 231.4 KiB |
| Security confirmation startup | 453.4 KiB | 131.8 KiB |
| Deferred (settings, dialogs, locales, …) | 1226.4 KiB | 387.2 KiB |

The last four palettes add about 2.8 KiB raw / 0.6 KiB gzip to each startup graph
compared with the eight-palette build. The shared stylesheet makes them available
to confirmations before their first render. The 10% growth allowance is unchanged.

CI writes the table with the change against the baseline to the job summary and keeps
`dist/bundle-report.json` as the `bundle-report` artifact.

Packaged startup timing is intentionally not used as a release gate at this stage. The Windows
`tauri-driver` setup opened its WebView on `ERR_FILE_NOT_FOUND` for both the baseline and current
debug binaries, so it could not provide a valid renderer-ready timestamp. Entry size and the bundle
budget remain the reproducible regression signals; they are not presented as wall-clock timing.

`npm run benchmark:cold-start` measures a built app instead: it launches the release exe from
`npm run build:tauri` several times and reads the paint timings over WebView2's DevTools port.
`#root` starts empty, so first-contentful-paint is React's first frame of the full main window. On
24 September 2026 (release build of `5db31b4`, Windows 11, six launches), from process spawn:
navigation starts after 294–361 ms, and the UI paints after 515–645 ms (median 594 ms). The first
launch followed the build, so the OS file cache was warm; a launch after a reboot was not measured.

The icon component was audited alongside the split. Its lookup maps are intentionally dynamic: all
file-category icons are reachable through extension classification, all site icons are selectable
and may be restored from persisted settings, and the remaining icons have static call sites. There
are therefore no unreachable icon exports for the bundler to remove. Splitting individual SVG paths
would add asynchronous fallback behavior to frequently rendered controls for negligible savings.

Translation resources are loaded on demand. English is the eager fallback; each of the other 26
locales is emitted as an independent chunk and fetched only when selected. In the historical
lazy-loading measurement above, each locale chunk was 25–56 kB; before the split, every locale
occupied a single 964.54 kB (265.50 kB gzip) startup chunk. The shared i18n runtime and English
fallback measured 74.72 kB (25.29 kB gzip). Use the build report for current sizes.

## Large directories

Run `npm run benchmark:frontend` to exercise the same filtering, folders-first sorting, and file
metadata functions used by `FilePane`. The benchmark generates deterministic entries and reports
the median of five warm runs so it is useful for comparing changes on the same machine; it is not a
cross-machine CI timeout.

Baseline from Node.js on 24 August 2026:

| Entries | Name sort | Filter + modified sort | Icon + type metadata |
| ---: | ---: | ---: | ---: |
| 10,000 | 2.12 ms | 4.26 ms | 0.98 ms |
| 50,000 | 13.18 ms | 21.64 ms | 5.46 ms |
| 100,000 | 25.83 ms | 54.16 ms | 10.73 ms |

After caching each metadata sort key once per entry instead of recomputing it for every comparator
call, the same-machine 100,000-entry filtered/modified sort measured 14.60 ms (down from 56.87 ms
in the immediately preceding baseline run). Name sorting improved from 28.50 ms to 22.56 ms in
that run; metadata generation remained comparable at 10.64 ms. Treat these as local comparative
figures rather than cross-machine limits.

The list is virtualized above 200 entries, so these figures isolate the full-list computations that
still occur before rendering. Filtering plus date sorting is currently the most expensive measured
scenario at 100,000 entries and is the first candidate if interactive search becomes visibly slow.

## Resource cleanup audit

The frontend currently has no `URL.createObjectURL` call, so there are no preview object URLs to
revoke. A source audit of global event listeners, timers, `ResizeObserver` instances, and Tauri
subscriptions found matching cleanup paths. This audit should be repeated when a preview feature or
another long-lived subscription is introduced.

The CSS decomposition audit found 356 class names and 564 top-level rules. It found no identical
duplicate rule blocks. Every apparent orphan was either a class assembled at runtime (`state-*`,
`status-*`, `col-*`, `dir-*`, or `log-line-*`) or a class-like word inside a comment, so no selector
was removed on uncertain static evidence.

The audited rules now live behind ordered `workspace.css` and `dialogs.css` facades, split by stable
component ownership without changing selector order. Playwright guards the desktop and narrow
workspace plus Settings and Site Manager dialogs against cascade regressions using the real React
tree and a deterministic in-memory platform API. Run `npm run test:visual`; baseline updates require
the explicit `npm run test:visual:update` command and a visual review.

## Transfer progress renders

Raw `transfer:progress` events update individual rows in the module-level transfer store.
Deferred progress notifications are coalesced over 16 ms; terminal changes flush immediately.
Mounted rows subscribe to their own values, while `TransferQueue` reads a revision counter.
The application composition root consumes `useTransferSummary`, whose snapshot stays the same
while its coarse status flags and counts are unchanged. Byte-only progress therefore does not
invalidate the application summary or either file pane.

Identity updates and unchanged rows do not notify subscribers. Queue ordering is cached by
structure revision for static columns; sorting by size, transferred bytes, progress, speed or
remaining time also follows progress revisions. Speed and remaining-time sorts additionally
follow the one-second speed tick. The store and queue suites cover these distinct update paths.

## Transfer concurrency

Recursive folder traversal runs in the backend, running child file transfers in parallel up to the pool and global concurrency limits (and one at a time for local copies).
Renderer-side local file copies and moves, and drops into a local pane, use a fan-out limit of
eight operations. Network file selections admit at most 64 items at a time as earlier ones settle,
so a 10,000-file selection does not build its whole queue in the renderer first. Backend pools
apply the connection and transfer limits independently; [resilience](resilience.md) lists the
queue's admission and history budgets.
Selected entries are indexed by name once before routing, avoiding repeated linear scans of large
directory listings.

Individual upload/download/copy lifecycle, retry, cancellation, and queue-wide actions live in
`useTransferLifecycle.ts`; recursive walking and local/remote pane routing remain in
`createTransferRouting.ts`. `useOverwriteApproval.ts` owns destination checks and serialized prompts;
`useTransfers.ts` composes these modules with the lifecycle and summary. Transfer IDs use a module-lifetime sequence and check the live store before
allocation, so remounting the application controller cannot overwrite an existing queue row.

## Search, logs and idle work

Site search prepares lowercase searchable text when the site snapshot changes. Each keystroke
then scans that index without rebuilding strings or looking up parents. Search preserves the
original result ordering and site references; replacing a site or parent invalidates the index.
`npm run benchmark:frontend` reports index construction separately from query time.

The log buffer retains at most 5,000 entries and 4 MiB of text, as many as the backend keeps. An oversized batch still consumes an ID per event,
but only retained entries are copied into stamped objects. Empty batches preserve snapshot
identity. IDs are allocated at subscription delivery, so React Strict Mode updater replay cannot
consume extra IDs. The benchmark includes 10,000–100,000-entry incoming batches.

The queue's one-second stalled-speed timer runs only while a row has `progress` status. Paused,
completed and empty queues do not request idle timer renders. Active transfers retain their
existing stalled-speed updates.

Local measurements on 7 September 2026, when the log buffer kept 500 entries (median of five
warm runs):

| Entries | Build site index | Query prepared index | Append log batch, retain 500 |
| ---: | ---: | ---: | ---: |
| 10,000 | 1.19 ms | 0.42 ms | 0.06 ms |
| 50,000 | 9.69 ms | 1.45 ms | 0.08 ms |
| 100,000 | 16.01 ms | 3.01 ms | 0.14 ms |

These isolate JavaScript computation, exclude rendering and IPC, and are not cross-machine limits.

## Grouped site sorting and byte labels

Automatic Site Manager sorting indexes non-folder entries by parent once. The output
keeps the existing folder order, sibling ordering, root ordering, stable ties and
entry references. Consuming each parent bucket avoids scanning all sites again for
every emitted row. Children are appended individually, avoiding JavaScript's function
argument limit for very large folders. A regression fixture covers 150,000 siblings.

Byte formatting translates only the selected unit instead of translating KB, MB, GB
and TB for every value. Translation still happens at each call, so switching languages
immediately changes labels without maintaining a separate translation cache.

`npm run benchmark:frontend` includes grouped site sorting (100 folders) and byte
formatting at 10,000, 50,000 and 100,000 entries. Local paired measurements on
7 September 2026, using identical inputs and medians of five warm runs:

| Scenario | Before | After |
| --- | ---: | ---: |
| 10,000 sites, name order | 447.30 ms | 1.02 ms |
| 10,000 sites, protocol order | 1,036.17 ms | 1.05 ms |
| 10,000 byte labels | 112.61 ms | 29.16 ms |

The comparison also asserted identical results for both sorting modes and byte labels.
These are computation measurements on this workstation, with other validation work
running concurrently, rather than UI latency guarantees or cross-machine limits.

## Component test pool

Vitest's default `forks` pool built a new jsdom for every test file: 48 files spent about 90 s of
their summed worker time creating environments. `vmThreads` builds one jsdom per worker and gives
each file a fresh VM context, so modules, `window.api`, timers and listeners still start clean per
file. `test/component` now runs on `vmThreads`.

Measured on 24 September 2026 on an idle 16-thread Windows machine, full component suite
(397 tests), wall time from process start to exit, peak working set summed over the Node processes:

| Pool | Runs (s) | Median | Median peak memory |
| --- | --- | ---: | ---: |
| `forks` | 19.7, 20.3, 21.1; 19.6, 19.6, 19.7, 20.0, 20.2 | 19.7 s | 3.0 GiB |
| `threads` | 19.8, 19.8, 19.9 | 19.8 s | 3.1 GiB |
| `vmThreads` | 17.6, 19.0, 19.3; 17.4, 17.8, 17.9, 18.1, 18.1 | 17.9 s | 3.1 GiB |

About 9% faster at the same memory; the two rounds' ranges do not overlap. Both pools pass the
whole suite with `--sequence.shuffle` under four seeds. Shuffling first exposed a leak between
tests: `TransferQueue` and `useFileColumns` kept the first canvas 2D context they were given, so a
test that mocked `getContext` set the text widths every later test measured. They now keep the
canvas and ask it for its context on each measurement. `isolate: false` was not tried: it would
share module state across files, which these tests are not written for.
