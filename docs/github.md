# GitHub repository setup

The public repository is `Smooveemaan/FTPeach`. Workflow responsibilities are
listed in [the GitHub configuration guide](../.github/WORKFLOWS.md).

## Before pushing

- Run `npm run check` from the repository root, after `git fetch`, with Docker
  running, and review the result. It runs everything `checks.yml` runs, the
  supply-chain, SAST, Linux build and packaged application checks included;
  the protocol compatibility suite runs before every release
  ([How releases are verified](release-trust.md#how-releases-are-verified)).
- Review the exact commits that will be published. The tracked secret check
  inspects current working files, not previous commits, and ignoring or
  deleting a file does not remove it from history.
- Exclude local settings, credentials, private keys, assistant instructions,
  development notes, logs and generated output. Review screenshots for private
  server names, addresses and paths.
- After a dependency or asset change, verify [asset provenance](legal/ASSET_PROVENANCE.md), the [license](../LICENSE)
  and [third-party notices](legal/THIRD_PARTY_NOTICES.txt).

## Repository settings

These settings live on GitHub and must be verified separately; committed workflow
files do not establish that they are enabled.

- Protect `master` and the `v*` release tags with the rulesets in
  [`.github/rulesets/`](../.github/rulesets/): on GitHub, open **Settings > Rules >
  Rulesets > New ruleset > Import a ruleset** and import each file.
  - `master.json` blocks deletion and force pushes, requires linear history, and
    requires `mode` plus `checks / result` on a branch that is up to date with
    `master`. `checks / result` runs on every non-cancelled CI run and fails if
    classification failed, if any required gate (or any job during a full run)
    did not succeed, or if any skipped matrix/job failed or was cancelled.
  - `release-tags.json` restricts creating, moving and deleting `v*` tags to
    repository administrators; on GitHub, the live creation rule permits the
    `RELEASE_TAG_KEY` deploy key used by `release.yml` after `release-tag`
    approval while updates and deletions remain administrator-only (tags never
    trigger a release build).
  - Repository administrators bypass `master.json` for direct pushes to `master`,
    while `release-tag` approval disallows administrator bypass (see
    [release-trust.md](release-trust.md#the-release-environment)).
- Enable private vulnerability reporting so the route in [SECURITY.md](../.github/SECURITY.md)
  is available. Enable secret scanning and push protection where available.
- Configure the protected `release` environment and its signing secrets as
  described in [updater signing](updater-signing.md).
- Set **Settings > Pages > Build and deployment > Source** to **GitHub Actions**
  so `pages.yml` can publish the website, and set the repository's website to
  <https://ftpeach.com/>.
- Verify the repository description, default branch and issue labels.

## CI on forks

`ci.yml` uses `pull_request`, with read-only checkout permissions and
`persist-credentials: false`. Keep pull-request jobs independent of signing
secrets. Release signing belongs to the protected `release` environment and
`release.yml`, triggered by a `Release-Check: true` push to `master` after full CI.

## Public release review

Review the draft release's version, installer, signatures, update manifest,
SBOMs and release notes before publishing. Verify the release assets and release notes against the
[release matrix](release-trust.md#release-matrix); post-publication update
checks run automatically through `release-published.yml`.
