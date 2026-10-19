# UI corrections for the approved release

These corrections follow the leader-eligibility commit
`38a15b933786ee92a5506c208d1ecaceb1201e99`. The user explicitly approved the
combined leader, navigation, photo and comparison corrections with “Fix those
and go live”. Current live commit `a468bf2` remains the rollback reference.

## Mobile navigation branding

Both pages raised the mobile header to z-index 100 while the guide drawer stayed
at 40 and the manager drawer at 90. The header therefore painted over the drawer
brand and close button. In the synthetic 360px guide reproduction, the two-row
header occupied 101.5px while the brand began at 68px. Larger wrapping text hid
even more. On short viewports, flex shrinking could reduce navigation to zero.

Scoped mobile CSS now keeps the header below each existing navigation/backdrop
layer. The drawer uses the viewport rather than an assumed header offset, so
header wrapping does not change the drawer's position. Branding/logo/close
controls do not shrink; navigation keeps at least one usable row. If large text
and a short viewport require more height, the drawer itself can scroll, with a
sticky close button and reachable logout. Opening resets outer drawer scroll so
the brand is visible again. Desktop rules are unchanged.

`tests/browser-mobile-navigation.test.mjs` executes the actual guide and manager
documents with synthetic identities and read-only synthetic APIs. Before the fix
both tests fail on obscured branding/close controls and zero-height navigation.
After the fix both pass across 360x800, 320x568, large-text/wrapped 320x568,
844x390, large-text/wrapped 740x320 and 1000x600 viewports. Checks include element
hit-testing, close/backdrop/Escape/navigation interactions, short-screen logout
access, resize changes and desktop 1440x900 geometry (guide 220px / manager 228px).

Before/after screenshots and geometry: `../mobile-drawer-evidence/`.
Targeted output: `../mobile-navigation-before.txt`, `../mobile-navigation-after.txt`.
No production data, application configuration or release action is involved.

## Guide profile photo selection and positioning

The old flow uploaded immediately on selection, waited for another identity read
before updating avatars, left the file input value set, and let old image-load
callbacks repaint newer images. A deterministic regression reproduced the last
race: loading the old image after the new image restored the old avatar.

Choosing a photo now opens an accessible native dialog with immediate decoded
preview, touch/mouse dragging, zoom slider, arrow controls/keys and reset. The
same file can be selected again. Selection/decode generations prevent stale
loads from replacing a newer selection or cancelled editor. Cancel performs no
upload and leaves the confirmed photo intact. Save bakes the positioned crop
into the existing 256x256 JPEG payload (quality .86), using the existing protected
upload endpoint, CSRF and 8 MB bounds. Server byte/type validation is unchanged.
No crop metadata, dependency, storage service or schema change is needed.

After a confirmed upload, all avatar placements use the already available crop
immediately; a stale identity read cannot restore the old photo. On reload they
use the canonical server photo, which contains the same baked crop. Failed
uploads keep the editor open for retry without changing the local confirmed
preview; they no longer claim a successful device-only fallback. URL resources
are released when replaced/cancelled/saved. Removing a photo updates the UI only
after a confirmed deletion response.

Browser evidence uses synthetic colored images only: touch pan and keyboard zoom
center a yellow target; decoded uploaded JPEG pixels prove the saved crop, and
the existing server validator accepts the bytes. It checks the first save across
sidebar/home/settings avatars, same-file selection, cancel, failed upload,
invalid/oversize input, canonical reload and short-landscape dialog bounds.
Unit tests cover old-avatar callbacks, stale identity reads, out-of-order decode,
cancellation and bounded crop geometry. Screenshots: `../photo-evidence/`.

The user subsequently approved the complete batch with “Fix those and go live”.
No production business photo will be changed as a test.

## Comparison headings on narrow screens

The guide's fixed-width numeric columns inherited `white-space: nowrap`, so the
full “JOINER average” heading painted into its neighbor. Headers now wrap within
their own cells at a readable 12px base size with existing text scaling. Narrow
layouts allocate more width to the long middle label; all four column meanings,
row headers and values remain intact. No values are truncated or hidden.

The manager view uses a flexible team-comparison panel rather than the same
table. Long names could still overflow its top-result row and rank chips; those
now wrap within the panel. Headings remain readable under text scaling.

Actual-page browser regressions cover both views at 320, 360, 620 and 844px,
English/Japanese and normal/extra-large text (32 combinations). Both tests fail
before the fix and pass afterward, checking text bounds, panel bounds and exact
preserved values. Before/after screenshots and measurements are in
`../comparison-evidence/`; output is in `../comparison-before.txt` and
`../comparison-after.txt`.

## Combined validation and release boundary

Node 24.21: **51 passed, zero failed/skipped**, including eight rendered browser
tests, PostgreSQL/SQLite, session security and prior schedule regressions. Output:
`../combined-release-tests.txt`; latest screenshots: `../combined-release-evidence/`.
The photo browser fixture also applies the app's existing CSP, including its
existing `data:`/`blob:` image allowance; no security policy change is needed.
Server syntax and whitespace checks pass. All test mutations are isolated local
synthetic data. No production assignment/profile mutation is used for acceptance.

Deployment health and an exact deployed commit cannot establish authenticated UI
acceptance. If the connected browser remains signed out, protected page/asset
inspection and live first-save/assignment acceptance must be reported as unverified.
