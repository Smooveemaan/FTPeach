# Flathub packaging (`com.ftpeach.FTPeach`)

This directory holds the Flathub manifest, desktop entry, and AppStream metainfo for FTPeach.
Flatpak builds use the separate overlay config [src-tauri/tauri.flatpak.conf.json](../../src-tauri/tauri.flatpak.conf.json)
and the `flatpak` Cargo feature so standard `.deb`, `.AppImage`, Windows, and macOS builds keep
`com.smooveemaan.ftpeach` unchanged.

## Generating offline sources

Before opening or updating a Flathub PR, pin `tag` and `commit` in `com.ftpeach.FTPeach.yml`,
update `<releases>` in `com.ftpeach.FTPeach.metainfo.xml`, and regenerate the offline dependency
manifests on Linux:

```bash
flatpak-cargo-generator src-tauri/Cargo.lock -o packaging/flatpak/cargo-sources.json
# Use flatpak-node-generator from flatpak/flatpak-builder-tools master (supports npm lockfileVersion 3):
flatpak-node-generator npm package-lock.json -o packaging/flatpak/node-sources.json
```

Verify that `org.freedesktop.Sdk.Extension.rust-stable` in the target GNOME runtime (`51`) provides a
Rust toolchain compatible with `src-tauri/Cargo.toml` (`edition = "2024"`) and `rust-toolchain.toml`
(the manifest passes `--ignore-rust-version` when the SDK extension lags slightly behind `rust-version`).

## Local build and lint (Linux)

```bash
flatpak run --command=flathub-build org.flatpak.Builder packaging/flatpak/com.ftpeach.FTPeach.yml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest packaging/flatpak/com.ftpeach.FTPeach.yml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder repo repo
flatpak run --command=flatpak-builder-lint org.flatpak.Builder appstream packaging/flatpak/com.ftpeach.FTPeach.metainfo.xml
```

Also verify single-instance activation inside the installed Flatpak: if `tauri-plugin-single-instance`
registers a bus name outside `com.ftpeach.FTPeach.*`, confirm whether `flatpak-builder-lint` requires
an exception or bus-name adjustment before submission.

## Domain verification (`ftpeach.com`)

After the initial Flathub PR is merged, place the Flathub verification token in
`site/.well-known/org.flathub.VerifiedApps.txt` and deploy GitHub Pages (or publish the DNS TXT
record at `_flathub.ftpeach.com`). `scripts/site/build.ts` copies `site/.well-known/` into
`dist-site/.well-known/`, and `.github/workflows/pages.yml` uploads hidden files.

## Flathub PR description template

```markdown
### Summary
Add FTPeach (`com.ftpeach.FTPeach`), an open-source (Apache-2.0) dual-pane FTP, FTPS, SFTP, and WebDAV client with an integrated SSH terminal.

### Sandbox permissions justification
- `--filesystem=host`: FTPeach is a dual-pane file transfer client whose local file pane browses and transfers files across local drives, removable media (`/mnt`, `/media`), and web roots (`/var/www`), matching the precedent of FileZilla (`org.filezillaproject.Filezilla`).
- `--talk-name=org.freedesktop.secrets`: Stores and unlocks saved server credentials via the system Secret Service keyring.
- `--talk-name=org.kde.StatusNotifierWatcher`: Shows the optional system tray icon via StatusNotifierItem (`ksni`).
- `--talk-name=org.freedesktop.Notifications`: Delivers transfer completion notifications with Wayland activation tokens.
- `--socket=ssh-auth`: Allows SFTP and SSH terminal connections to use the user's SSH agent.
```
