# Asset provenance

## FTPeach application icon and logo

The FTPeach application icon, logo, favicon, and their size/platform variants
in `public/favicon.ico` and `src-tauri/icons/` are original works created by
Leonid Lozovskii (Smooveemaan), the FTPeach copyright holder. They are not
derived from third-party artwork. `src-tauri/installer/dmg-background.png` and
`src-tauri/installer/dmg-volume.icns` are likewise original project assets
rendered for the macOS disk image window and mounted volume icon from FTPeach's
dark Peach palette and logo by `scripts/release/dmg-background.ts` and
`scripts/release/dmg-volume-icon.ts`.

These project-specific assets are distributed as part of FTPeach under the
project's Apache License, Version 2.0. This statement does not apply to the
third-party interface icons identified in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).

## README, website and release-note media

The application screenshots `assets/screenshots/ftpeach-dark.png` and
`assets/screenshots/ftpeach-light.png`, the demo videos in `site/video/`, and
the link previews `site/images/og.jpg` and `assets/github-social.jpg` are
original works by Leonid Lozovskii (Smooveemaan) and are covered by the same
statement as the application icon above. The screenshots and videos are
captured from the running application by the maintainer's capture tool, which
also draws their window frame and shadow; they contain no third-party artwork
beyond the interface icons noted above.

The same tool also captures every color scheme from the same application state.
It exports unlabelled WebP previews with the palette-specific window border,
and their names and colors to `site/images/palettes/` for the website's
on-demand theme picker. The static README images
`assets/screenshots/ftpeach-palettes-dark.webp` and
`assets/screenshots/ftpeach-palettes-light.webp` each combine seven selected
previews in diagonal strips across one window, using the website's top crop and
fading bottom edge. They use the same artwork and palette notices as the
application.

`assets/badges/kofi-*.png`, `assets/badges/patreon-*.png`, and the `*-button-*.svg` wrappers around them are the Ko-fi logo
from Ko-fi's official press kit and the horizontal Patreon logo from Patreon's
official brand assets, rendered for GitHub's light theme and, with the dark ink
turned white, for its dark theme. They are Ko-fi's and Patreon's trademarks, used
only to link to the project's pages there from the README and the release notes;
they are not shipped in the application and are not licensed under FTPeach's
Apache License.

## Community color palettes

Orchid (Dracula), Bluebell (Catppuccin), Frost (Nord) and Lagoon (Solarized) in
`src/styles/palettes.css` adapt the upstream palettes identified in
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt). The original names remain their stored identifiers. Their original MIT
licenses and copyright notices are included there and shipped with the application.
These are FTPeach adaptations, not official ports or endorsements.

Catppuccin uses Mocha for dark mode and Latte for light mode. Solarized uses its
dark and light bases. Dracula light is an original FTPeach companion to the open
Dracula palette, not Dracula PRO or Alucard. Nord light uses the Snow Storm bases.
Some surface, muted-text and accent shades are adjusted for readable file-manager
controls. Status and file-type colors retain FTPeach semantics.

Peach, Graphite, Ocean, Forest, Onyx (stored as `black`), Ash (stored as `gray`),
Sand, Rose, Grass (stored as `leaves`), Midnight, Plum, Amber, Linen, Emerald,
Storm and Ruby are original FTPeach palettes under the project license. Onyx and
Ash use achromatic surfaces, borders, text and primary controls; status and
file-type colors keep their existing meanings.
