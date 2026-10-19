# Pending UI corrections — do not publish

These local corrections follow the unpublished leader-eligibility commit
`38a15b933786ee92a5506c208d1ecaceb1201e99`. The user is still collecting bugs;
push and deployment are explicitly on hold.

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
