# GitHub configuration

| Workflow | Trigger | Purpose |
| --- | --- | --- |
| `ci.yml` | Push to `master`, pull request, manual full run | Calls the shared verification suite; an exact `Release-Check: true` line in the last push commit on `master` selects full checks and continues directly into the release chain (`needs: [mode, checks, private-check]`). A newer push to a pull request cancels its older run, while every push to `master` runs to the end. |
| `checks.yml` | Reusable workflow | Ordinary pushes run baseline checks plus lint, tests, build and SAST for the affected code. Coverage, visual tests, language layout audits and cross-platform builds run only for releases or manual full CI. Parser changes also replay saved regression inputs. |
| `release.yml` | Called by release-check CI; manual `resume` or `deploy` on `master` | Builds, signs and attests release packages (`build-windows` for `0.6.x`; `build-macos`, `build-linux` and `build-windows` including MSIX for `>= 0.7.0`), runs automated package acceptance (`acceptance`, `acceptance-macos`, `acceptance-linux`), then pauses on the protected `release-tag` environment for the single deploy approval before creating the annotated tag and clean draft release. Recovery reuses retained packages and unaffected results ([release-trust.md](../docs/release-trust.md)). |
| `release-published.yml` | Release published by the owner, manual dry-run | Downloads public packages on `ubuntu-24.04`, checks accepted hashes against the retained candidate artifact, verifies provenance attestations, `node:crypto` Ed25519 updater signatures, `latest.json` and Pages availability, then verifies real public-feed updates on `windows-2025` (`installed`, `portable`), plus `macos-15` and `ubuntu-22.04` (`appimage`, `deb`) whenever the previous published release is multi-platform (`>= 0.7.0`). |
| `pages.yml` | Push to `master` touching site inputs, guide Markdown, npm dependencies or its workflow, a published release, daily at 04:17 UTC, manual run | Builds the home page and `docs/guide/` with shared styles and fonts, the latest release's download links and public counts, then deploys them to GitHub Pages. |
| `security-audit.yml` | Monday at 04:17 UTC, manual run | Audits Rust and npm advisories, checks RustSec exception classifications and fuzzes protocol parsers. |
| `i18n-audit.yml` | Tuesday at 04:37 UTC, manual run | Runs the sharded visual layout audit in every language and the pseudo-locale. |
| `installer.yml` | Reusable release gate, Wednesday at 05:17 UTC, manual run | Accepts retained production packages without rebuilding (`portable` and installer/updater scenarios on `windows-2025`, with `shell` and `notification` in a parallel non-blocking `shell-diagnostics` job); the scheduled and manual diagnostic paths keep separate test-key scenarios. |

## Maintenance

- Keep shared verification steps in `checks.yml`; keep `npm run check` aligned with `npm run check:ci-parity`.
- `scripts/checks/classify-changes.ts` selects job IDs directly; every conditional job consumes that list. Tests in `test/unit/tooling/classifyChanges.test.ts` cover path selection and workflow wiring. Rust `include_str!`/`include_bytes!` inputs select Rust checks alongside their other consumers. Unknown paths select all ordinary code checks. Website publishing and installer verification remain in their own workflows.
- Inside `supply-chain`, locale validation, generated docs, guide test links, formatting and duplication checks run only when their inputs change. Security checks always run. Full runs include all five checks; if classification fails, all five run as a fallback.
- Changes to check tooling run lint, typecheck and non-site tooling tests without application tests or a build; website script changes also run lint and typecheck in CI while `pages.yml` runs `npm run site:test`. The `result` job aggregates every gate (including matrix shards) into a single status check (`checks / result`) for branch protection so skipped matrices do not block pull requests. Script-only `package.json` changes select their consumers; other manifest changes and lockfile changes still check the application and website. Pages classifies push contents before installing dependencies or browsers.
- To run the full suite manually, use **Actions → CI → Run workflow**. Releases pass `force-all: true` to the same shared workflow.
- Documents and changelogs are updated when behavior changes; commit exemption trailers are not required. `check:verified-by` validates optional guide links.
- Preserve workflow and job identifiers when editing: branch protection references `mode` and `checks / result`.
- Pin third-party actions to full commit SHAs with version comments, and container images to digests.
- Declare permissions per job and disable persisted checkout credentials.
- `dependabot.yml` checks npm, Cargo and GitHub Actions monthly. npm and Cargo minor/patch updates are grouped; major updates are ignored for manual review.
- `CODEOWNERS` assigns GitHub configuration and security-sensitive files to the repository security owner.

## Contributions

`ISSUE_TEMPLATE/` holds the issue forms for bug reports, feature requests and translation problems; blank issues are off, and `config.yml` links the security policy and the documentation instead. Follow the [security policy](SECURITY.md) for vulnerabilities. Pull requests are not accepted; `PULL_REQUEST_TEMPLATE.md` says so and points to the issues. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to report issues and why pull requests are closed.
