# 04 - Electron 44 window chrome: frameless, rounded, transparent, and "glass" mode

Research date: 2026-10-11. Target: Electron 44.7.0 (Chromium 152.0.7977.130, Node 24.21.0, V8 15.2), electron-vite 5.0.0, Vite 7.3.7, React 19, TypeScript 5.9.
Primary platform: Windows 11 (dev box is 10.0.26200 = 25H2). Must degrade sensibly on Windows 10, macOS 13+, and Linux.

Statements marked **[source-verified]** were checked against the Electron `44-x-y` branch source, not only the docs. Statements marked **[unverified]** are reasonable but were not confirmed and should be tested.

---

## 0. TL;DR - decisions the build should adopt

1. **Do not use `transparent: true` for the main window on Windows.** Create a frameless but opaque window: `frame: false` with the default `thickFrame: true`. DWM then rounds the corners (8 px on Windows 11), draws the native shadow and resize borders, and keeps Snap, Win+Arrow, double-click-to-maximize, and the minimize/maximize animations. A transparent window loses all of these, and on Windows its corners cannot be rounded once acrylic is applied (section 2).
2. **Implement "colorful" mode in CSS.** The renderer paints an opaque, animated purple/pink/blue aurora over the whole window. The `html` and `body` backgrounds always stay transparent, and the aurora is a full-bleed layer.
3. **Implement "glass" mode with the OS material, switched at runtime. No window recreation is needed.**
   - **Windows 11 22H2+ (build >= 22621):** `win.setBackgroundMaterial('acrylic')` on enter. On exit, call `win.setBackgroundMaterial('none')` and **then** `win.setBackgroundColor(BASE)`. Electron resets the background to white on `'none'`.
   - **macOS:** create the window with `vibrancy: 'under-window'` so it is translucent from birth, then toggle with `win.setVibrancy('under-window' | null, { animationDuration })`. Adding vibrancy at runtime to a window that was not created translucent shows no effect.
   - **Linux, Windows 10, and Windows 11 21H2:** no OS blur API is available. Use a CSS "faux glass" look: opaque, neutral, frosted with a noise texture.
4. **Make the mode switch a liquid cross-fade.**
   - Entering glass: apply the native material first, then fade the aurora out.
   - Leaving glass: fade the aurora in first so it covers everything, then remove the native material. This hides the one-frame white flash from `setBackgroundMaterial('none')`.
5. **Draw the racing glow line inside the window edge with an SVG overlay.** Use `stroke-dashoffset` driven by the Web Animations API. Match its corner radius to the window's real corner radius, which the main process reports. Set the radius to 0 when the window is maximized, snapped, or fullscreen. Pause the animation when the window is unfocused or hidden, or when reduced motion is on.
6. **Use custom HTML window controls on Windows and Linux.** Wire minimize, maximize, and close through narrow IPC calls. On macOS use `titleBarStyle: 'hidden'` with native traffic lights. The custom HTML buttons lose the Windows 11 Snap Layouts hover flyout (Win+Z still works). Window Controls Overlay is the alternative if that flyout matters.
7. **Use built-in window state persistence:** `name: 'main'` plus `windowStatePersistence: true` (new in Electron 44, experimental). Drop electron-window-state-style packages.
8. **Apply this security baseline:**
   - `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and `app.enableSandbox()`.
   - The preload is a fully bundled CommonJS file (`externalizeDeps: false`).
   - Serve the app from `app://bundle` (`protocol.registerSource`, experimental since 44.6, with a fallback to `protocol.handle`), never `file://`.
   - The CSP is set by the main process: strict in production, with a dev-only relaxation for the React Refresh inline preamble.
   - Navigation and new windows are denied, and `openExternal` is allowlisted to http(s).
   - API keys are encrypted with `safeStorage.encryptStringAsync`, kept in the main process only, and never sent to the renderer.
9. **Remove `@electron-toolkit/preload` from the template.** It exposes a generic `ipcRenderer` bridge, which goes against Electron security checklist item 20. Set `sandbox: true`; the scaffold ships with `sandbox: false`.
10. **Package with electron-builder 26 (NSIS, x64 and arm64).** Set `electronFuses`, but keep `runAsNode` in mind: disabling it breaks `child_process.fork`. The agent/tool runner must use `utilityProcess`.

---

## 1. Version facts that matter (Electron 44)

| Fact | Value / impact | Source |
|---|---|---|
| Latest stable | 44.7.0 (Oct 7, 2026); Chromium 152.0.7977.130, Node 24.21.0 | releases.electronjs.org/release/v44.7.0 |
| 44.0.0 GA | Aug 25, 2026 | electronjs.org/blog/electron-44-0 |
| OS floor | Windows 10+, macOS 13 Ventura+ (macOS 12 dropped), Linux x64/arm64; **no ia32/armv7l builds** | Electron 44 blog, README |
| New: window state persistence | `name` + `windowStatePersistence` (experimental), `persisted-state-restored` event, `BaseWindow.clearPersistedState(name)` | tutorial/window-state-persistence |
| Fixed in 44.3.0 | maximize/fullscreen transitions now trigger a state save (PR #53566). Writes are batched (~10 s PrefService timer). | releases.electronjs.org/pr/53566 |
| New in 44.3.0 | `ELECTRON_DEBUG_DRAGGABLE_REGIONS=1` env var paints drag regions (debug only) | 44.3.0 notes, custom-window-interactions tutorial |
| New in 44.6.0 | `protocol.registerSource()` (experimental): serve a scheme from disk with no JS handler, per-route headers | docs/api/protocol.md (44-x-y) |
| Linux | Frameless windows get rounded corners by default (CSD), and transparent frameless windows are now resizable | v44.0.0 notes |
| Breaking | `clipboard` module is no longer exposed to renderers. Use `navigator.clipboard` (needs the `clipboard-sanitized-write` permission) or a narrow IPC. | Electron 44 blog |
| Supported lines | 44 is current. 41 is EOL. 43 is kept for 32-bit until Jan 2027. | Electron 44 blog |

---

## 2. How Electron 44 actually implements these options on Windows [source-verified]

The source was read from `electron/electron@44-x-y`, mainly `shell/browser/native_window_views.cc`, `native_window.cc`, `api/electron_api_browser_window.cc`, and `ui/win/electron_desktop_window_tree_host_win.cc`.

| Option / API | What it really does on Windows | Consequence for us |
|---|---|---|
| `transparent: true` | Forces `thick_frame_ = false`. The window then has no `WS_THICKFRAME` and no `WS_CAPTION`, `rounded_corner_ = false`, and `shadow_type = kNone` (frameless and translucent). It is layered, per-pixel-alpha composited. | **No DWM rounded corners, no DWM shadow, no Aero Snap or snap layouts, no system maximize.** Microsoft's own docs say per-pixel-alpha windows "cannot ever be rounded". |
| `maximize()` on a transparent window | Not a real maximize. Electron saves `restore_bounds_` and calls `SetBounds(display.work_area())`. `isMaximized()` returns true only if the bounds **equal** the work area. Unmaximize/restore calls `SetBounds(restore_bounds_)`. | A "fake maximize". PR #49428's own test matrix lists `restore()` after `maximize()` as **FAIL** for `frame:false, transparent:true`. Double-click on a drag region and the system menu maximize are disabled for transparent windows (documented). |
| User resize of a transparent frameless window | `CanResize()` returns `resizable_` for frameless windows (PR #49428, backported to 39-42, present in 44). Resizing works through Chromium hit-testing, not `WS_THICKFRAME`. | The docs still say "transparent windows are not resizable". That is outdated for frameless windows in 44, but resize targets sit inside the content (PR #50706 only moved them outward for `thickFrame: true`). |
| `setResizable()` on a transparent window | Guarded so it does not add `WS_THICKFRAME` (PR #51175 / backport #51218). Adding that style "destroys transparency on layered windows". | Fixed in 44. On older lines, toggling resizable broke transparency (#48421). |
| `frame: false`, thickFrame default | Style is `WS_CAPTION \| WS_OVERLAPPED \| WS_THICKFRAME \| WS_MINIMIZEBOX \| WS_MAXIMIZEBOX`. `SetRoundedCorners(true)` sets `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND` on Windows 11. Client-area insets give outer resize targets (PR #50706, 41+). | **Rounded corners, shadow, Snap, and animations are all native.** This is the recommended base. |
| `roundedCorners` | Applies only to frameless windows. No effect below build 22000. It is **ignored when thickFrame is false**, which includes every transparent window. | Leave the default `true`. |
| `hasShadow` | Default `true`. On Windows a transparent frameless window gets `shadow_type = kNone` regardless. On macOS, a `transparent` window's `clearColor` background "will also hide the shadow" (source comment in `native_window_mac.mm`); `win.invalidateShadow()` recomputes it. | Leave it alone on the recommended opaque window: DWM (Windows), AppKit (macOS) and CSD (Linux) draw the shadow. Only the optional transparent "floating island" variant sets `hasShadow: false` and paints its own CSS shadow inside the margin. |
| Corner radius value | DWM offers only `DWMWCP_ROUND` (8 px) or `DWMWCP_ROUNDSMALL` (4 px); Electron exposes just the boolean `roundedCorners`. macOS masks vibrancy with a fixed 9 pt radius (`UpdateVibrancyRadii`, 0 in fullscreen). | **A user-adjustable window corner radius is impossible on an opaque window.** Inner panels can use any radius; the window edge cannot. |
| `backgroundMaterial` / `setBackgroundMaterial(m)` | Returns early if the OS is older than **Windows 11 22H2** (DWM backdrop needs build 22621). For a frameless window and `m` in {mica, acrylic, tabbed}, it calls `DwmExtendFrameIntoClientArea({-1,-1,-1,-1})` and `DWMWA_SYSTEMBACKDROP_TYPE`, marks the host translucent, updates window transparency, sets `DWMWA_CAPTION_COLOR = DWMWA_COLOR_NONE`, and sends `WM_NCACTIVATE`. | **This works at runtime on a non-transparent frameless window**, which is exactly the switch we need. |
| `BrowserWindow.setBackgroundMaterial(m)` (JS wrapper) | mica, acrylic, or tabbed: `SetBackgroundColor('#00000000')`. **`'none'`: `SetBackgroundColor('#FFFFFF')`.** | Always call `win.setBackgroundColor(BASE)` right after `'none'`. Otherwise the window is white wherever the page is transparent. |
| `IsTranslucent()` | True if `transparent`, or if `backgroundMaterial` is non-empty and not `'none'`. **`'auto'` counts as translucent.** | Do not pass `backgroundMaterial: 'auto'`. Only pass the option when glass is active. A third-party report also links passing `'none'` at construction to maximize problems (Hermes #94319; [unverified] against this source). |
| Background color at construction | An explicit `backgroundColor` wins. Otherwise, if the window is translucent, the color is transparent. The same color is copied to the WebContents. | When starting in glass mode, **omit `backgroundColor`**. |
| Opaque vs translucent compositing | `ShouldWindowContentsBeTransparent()` returns true only if `opacity < 1` or `IsTranslucent()` (PR #39895). Opaque windows use `DXGI_ALPHA_MODE_IGNORE`. Translucent windows use premultiplied alpha, and every animated frame costs extra DWM work (measured 6-18% DWM GPU usage drop to under 1% in that PR). | The colorful mode stays opaque, which keeps the aurora animation cheap. Glass mode costs more, so throttle animations in glass mode. |
| Maximized frameless window with a material | `GetDwmFrameInsetsInPixels` skips the zero-inset trick when a material is set, because it would break acrylic (PR #47386). | Possible ~8 px bleed of the backdrop onto an adjacent monitor when glass mode is maximized [unverified]. Test on multi-monitor setups. |
| `accentColor` / `win.setAccentColor(c)` | Sets `DWMWA_BORDER_COLOR` (Windows 11) to the window's 1 px DWM border. Alpha is ignored. `false` gives the default gray, `null` follows the system. | Free color hook. Tint the native 1 px border violet in colorful mode and a neutral lilac or white in glass mode. |
| `win.isSnapped()` (Windows) | Wraps `IsWindowArranged()`. | Use it to square off CSS corners or the glow when the window is snapped. DWM does not round snapped or maximized windows. |

### Known Windows material and transparency bugs (status as of Oct 2026)

| Issue | Symptom | Status |
|---|---|---|
| [#46753](https://github.com/electron/electron/issues/46753) | Acrylic or Mica lost and corners lost after some maximize/restore sequences (drag-to-top, double-click) on frameless windows | Closed by [PR #47386](https://github.com/electron/electron/pull/47386), backported to 36, 37, and 38. Re-test drag-snap maximize. |
| [#41824](https://github.com/electron/electron/issues/41824) | Mica plus maximize turns black permanently | Closed by PR #45456. Later reports say drag-to-top and Win+Up still break it. Third parties used a "work-area fake maximize". |
| [#48031](https://github.com/electron/electron/issues/48031) | Material black or missing with Windows **Energy Saver** on, after focus loss, or after dragging partly off-screen (Windows 11 24H2) | Closed as stale or "not planned" (Mar 2026). **Treat as live.** Mitigation: a CSS tint layer keeps the UI legible when the backdrop turns black. |
| [#47510](https://github.com/electron/electron/issues/47510) | `transparent: true` plus acrylic shows the material, but **the window can no longer have rounded corners**. The transparent corner pixels get the material too. | Not planned. **This is why glass mode must not be built on a transparent window.** |
| [#38454](https://github.com/electron/electron/issues/38454), [#39959](https://github.com/electron/electron/issues/39959) | Material appears only after a resize | Fixed in 2025 (PR #46657, "backgroundMaterial on initial activate"). If it reappears, nudge the window bounds by 1 px and back. |
| [#48554](https://github.com/electron/electron/issues/48554) | Electron 39 regression: transparent frameless windows not resizable | Fixed by [PR #49428](https://github.com/electron/electron/pull/49428) (39-42 backports, included in 44). |
| [PR #50706](https://github.com/electron/electron/pull/50706) follow-ups | Users report frameless plus thickFrame windows growing by about 16x8 DIP, or black edges under DPI scaling, on 41.3 and 42 | PR #51252 ("stable bounds when toggling setResizable") is in 44. **Test at 125%, 150%, and mixed-DPI multi-monitor**, especially with `windowStatePersistence`. |
| PRs #51562, #51503, #51732 (all in v44.0.0 notes) | Frameless windows shrinking after constraints / `setResizable` / `win.center()` on Windows; external resize band positioning and DPI scaling | Fixed in 44.0.0. If bounds still drift with `windowStatePersistence`, file against 44.x with a mixed-DPI repro. |
| [#40515](https://github.com/electron/electron/issues/40515) | Black instead of transparent on some GPUs | Some users fixed it by disabling hardware acceleration. Keep a "disable GPU acceleration" escape hatch in settings: `app.disableHardwareAcceleration()` before ready, applied on restart. |

### What Windows itself does to acrylic (by design, not a bug)

Microsoft's [Materials overview](https://learn.microsoft.com/en-us/windows/apps/develop/ui/materials) lists the cases where acrylic falls back to a solid color:
- Transparency effects are off in Settings.
- Battery or Energy Saver is on. This affects acrylic only; Mica is unaffected.
- Remote Desktop or a VM.
- Insufficient GPU (needs DX11).
- High contrast.

Background acrylic also turns solid when the window is **inactive**. `DWMSBT_TRANSIENTWINDOW` is "Desktop Acrylic, brightest variant", and `DWMSBT_MAINWINDOW` is Mica, which only tints from the wallpaper and is not see-through ([DWM_SYSTEMBACKDROP_TYPE](https://learn.microsoft.com/en-us/windows/win32/api/dwmapi/ne-dwmapi-dwm_systembackdrop_type), minimum build 22621).

So:
- **Use `acrylic` for the user's "transparent and blurry" request.** Offer `mica` as a "Glass (subtle / battery friendly)" option.
- The UI must look intentional when the backdrop is a solid fallback, for example when the window is unfocused.
- The backdrop tint follows the window's immersive dark mode, which Electron sets from `nativeTheme`. For dark glass, set `nativeTheme.themeSource = 'dark'`. [unverified for every build; check visually]

---

## 3. Why CSS cannot blur the desktop

`backdrop-filter` and `filter: blur()` operate only on pixels **inside the page's own compositor surface**. Electron's docs state it directly: "The CSS blur() filter only affects the window's own web contents, so it cannot blur content behind the window" ([custom-window-styles](https://www.electronjs.org/docs/latest/tutorial/custom-window-styles#limitations)).

In a transparent window, the area behind the page is just alpha 0. DWM or the macOS WindowServer composites the desktop *after* Chromium has finished, so `backdrop-filter` has nothing from the desktop to sample. Real background blur needs the OS compositor:
- **Windows 11 22H2+:** DWM system backdrop (`setBackgroundMaterial`).
- **macOS:** `NSVisualEffectView` (`vibrancy`), or `NSGlassEffectView` on macOS 26 through private API.
- **Linux:** only the compositor's own blur rules (for example KWin "blur" or Hyprland `decoration:blur` on transparent windows). Electron has no API for it.

Inside the app, `backdrop-filter` is still useful: frosted panels over the aurora in colorful mode. In glass mode, panels over a transparent page area have nothing to sample, so `backdrop-filter` does nothing there. The OS material already provides the blur.

---

## 4. Architecture: one window, two skins

```
BrowserWindow (frameless, opaque by default, never `transparent` on Windows)
 ├─ native layer:  Windows: none | DWM acrylic/mica     macOS: vibrancy view (created at birth)
 └─ web layer (html/body transparent)
     ├─ .aurora        (opaque animated gradient; fades out in glass mode, visibility:hidden when out)
     ├─ .app-shell     (sidebar | chat | scratchpad; surfaces read CSS tokens per mode)
     ├─ .titlebar      (drag region + custom buttons; macOS: traffic-light inset)
     └─ <RaceGlow/>    (SVG ring at the window edge; radius = OS corner radius)
```

### Runtime switch sequence (no recreation)

```
colorful -> glass                      glass -> colorful
1. renderer: invoke appearance:set     1. renderer: data-appearance="colorful" (aurora fades IN, 420ms)
2. main: setBackgroundMaterial(        2. wait transitionend (aurora now covers 100% of the window)
   'acrylic')  | setVibrancy(...)      3. renderer: invoke appearance:set
3. main returns {backend}              4. main: setBackgroundMaterial('none') + setBackgroundColor(BASE)
4. renderer: data-appearance="glass"      | setVibrancy(null)
   (aurora fades OUT, 420ms)           5. Electron's white reset is invisible: it sits under the opaque aurora
```

### Why not `transparent: true` (Windows)

Section 2 is the evidence. A transparent window gives up DWM rounding, the DWM shadow, Snap, Win+Arrow, the native maximize (Electron fakes it and restore is flaky), double-click-to-maximize, and minimize/maximize animations. It needs `transparent` fixed at construction, so switching to glass would require window recreation. Acrylic cannot be combined with CSS-rounded corners (#47510). Every animated frame also costs more DWM work.

The **only** gains are a custom corner radius (more than 8 px) and an outer bloom for the glow that extends past the window. Those are not worth the cost on Windows.

### Optional "floating island" variant (not v1)

If the product later wants a larger radius and an outer bloom, it would be a separate window style:
- `transparent: true`, `hasShadow: false`.
- About 12 px of transparent margin for the bloom.
- The margin captures clicks: transparent pixels are not click-through. Fixing that needs the `setIgnoreMouseEvents(true, { forward: true })` toggle on hover.
- Own maximize logic.

**Switching into or out of it requires recreating the window** (section 7.9). The same recreation path also enables a Linux "real see-through" mode where the compositor blurs a transparent window.

---

## 5. Per-OS fallback matrix

| Platform / condition | Colorful mode | Glass backend | Corners | Shadow | Switch at runtime? | Notes |
|---|---|---|---|---|---|---|
| **Windows 11 22H2+** (build >= 22621; 22631 = 23H2, 26100 = 24H2, 26200 = 25H2) | Opaque CSS aurora | DWM **acrylic** (option: mica) via `setBackgroundMaterial` | DWM 8 px (square when maximized or snapped) | DWM | **Yes**, no recreation | Solid fallback when inactive, Transparency effects off, Energy Saver on, RDP, or high contrast. #48031 black-backdrop risk. |
| **Windows 11 21H2** (22000-22620) | Same | CSS faux glass | DWM 8 px | DWM | Yes (CSS only) | `setBackgroundMaterial` is a no-op below 22H2 |
| **Windows 10** (< 22000) | Same | CSS faux glass | **Square** (`roundedCorners` has no effect) | DWM | Yes (CSS only) | Rounded corners would only be possible with the transparent variant (recreation). Windows 10 is out of mainstream support, so accept square corners. |
| **macOS 13-26** | Opaque CSS. Vibrancy removed with `setVibrancy(null)`. | `NSVisualEffectView` `under-window`, `visualEffectState: 'active'` | Native (radius differs by OS; larger and window-dependent on macOS 26) | Native | **Yes**, *only if created with `vibrancy`* | Optional real Liquid Glass: `electron-liquid-glass` (private `NSGlassEffectView`, macOS 26+; App Store risk) |
| **Linux** (X11 / Wayland) | Opaque CSS | CSS faux glass | CSD rounded (Electron 44 default) | CSD | Yes (CSS) | Optional "see-through" requires `transparent: true`, which means recreation. Blur only if the user's compositor blurs it (KWin rules, Hyprland). |
| `nativeTheme.prefersReducedTransparency` or `inForcedColorsMode` | Opaque | **Force opaque** (no material) | | | | Also respect the CSS `prefers-reduced-transparency` and `forced-colors` media queries |
| `systemPreferences.getAnimationSettings().shouldRenderRichAnimation === false` (RDP etc.) | Static aurora | | | | | Disable the aurora animation and the race glow |

---

## 6. IPC channel list (window controls and appearance)

All channels are namespaced, typed in `src/shared/ipc.ts`, and **every handler validates `event.senderFrame`** (section 7.5). The renderer never gets `ipcRenderer`; it gets only these wrappers.

| Channel | Direction | Kind | Payload | Returns / notes |
|---|---|---|---|---|
| `win:minimize` | R to M | `send` | none | none |
| `win:toggle-maximize` | R to M | `invoke` | none | `WindowState`. Uses `isMaximized()`, then `unmaximize()` or `maximize()`. |
| `win:close` | R to M | `send` | none | none. Main may intercept for "unsaved changes". |
| `win:get-state` | R to M | `invoke` | none | `WindowState { maximized, fullscreen, focused, snapped }` |
| `win:state` | M to R | push | `WindowState` | Sent on `maximize`, `unmaximize`, `enter-full-screen`, `leave-full-screen`, `focus`, `blur`, `restore`, `resized`, `moved` |
| `win:get-capabilities` | R to M | `invoke` | none | `WindowCapabilities { platform, osBuild, nativeGlass, glassBackends, cornerRadius, cornersBy, controls }` |
| `appearance:get` | R to M | `invoke` | none | `AppliedAppearance` (persisted settings plus active backend) |
| `appearance:set` | R to M | `invoke` | `Partial<AppearanceSettings>` | `AppliedAppearance`. Applies the native material, persists, and returns the backend actually used. |
| `appearance:changed` | M to R | push | `AppliedAppearance` | For multi-window sync and for the main process forcing opaque on reduced-transparency changes |
| `system:theme-changed` | M to R | push | `{ dark, reducedTransparency, forcedColors }` | From `nativeTheme.on('updated')` |
| `shell:open-external` | R to M | `invoke` | `url: string` | `boolean`. Allowlisted to `https:`, `http:`, and `mailto:` only. |

The folder and file pickers ("folder icon" and "file icon" in the composer) belong to the workspace report. They should follow the same pattern: `dialog.showOpenDialog(win, …)` in main behind `workspace:pick-folders` and `workspace:pick-files` invokes. Drag-and-dropped files need `webUtils.getPathForFile(file)` in the preload, because `File.path` was removed in Electron 32.

---

## 7. Recommended code

Layout (electron-vite 5 defaults, plus a `shared` folder):

```
src/
  shared/ipc.ts                 # channel names + types (imported by main, preload, renderer)
  main/index.ts                 # app lifecycle, protocol, security, create window
  main/window/platform.ts       # capability detection
  main/window/createMainWindow.ts
  main/window/appearance.ts     # native material switching
  main/window/ipc.ts            # IPC handlers + sender validation + state push
  main/security.ts              # CSP, navigation, permissions
  main/secrets.ts               # safeStorage vault for API keys
  preload/index.ts              # contextBridge API (sandboxed, CJS, self-contained)
  preload/index.d.ts            # window.api typing
  renderer/index.html
  renderer/src/{main.tsx, App.tsx, chrome/TitleBar.tsx, chrome/RaceGlow.tsx, chrome/useWindowChrome.ts, styles/chrome.css}
```

### 7.1 `src/shared/ipc.ts`

```ts
export const IPC = {
  winMinimize: 'win:minimize',
  winToggleMaximize: 'win:toggle-maximize',
  winClose: 'win:close',
  winGetState: 'win:get-state',
  winState: 'win:state',
  winGetCapabilities: 'win:get-capabilities',
  appearanceGet: 'appearance:get',
  appearanceSet: 'appearance:set',
  appearanceChanged: 'appearance:changed',
  systemThemeChanged: 'system:theme-changed',
  shellOpenExternal: 'shell:open-external',
} as const;

export type Platform = 'win32' | 'darwin' | 'linux';
export type AppearanceMode = 'colorful' | 'glass';
/** Windows-only choice; macOS always uses vibrancy, others use CSS. */
export type WinGlassMaterial = 'acrylic' | 'mica';
export type GlassBackend = 'win-acrylic' | 'win-mica' | 'mac-vibrancy' | 'css';

export interface AppearanceSettings {
  mode: AppearanceMode;
  winGlassMaterial: WinGlassMaterial;
  raceGlow: boolean;
}
export interface AppliedAppearance extends AppearanceSettings {
  /** What is actually painting behind the page right now. */
  backend: GlassBackend | 'opaque';
}
export interface WindowState {
  maximized: boolean;
  fullscreen: boolean;
  focused: boolean;
  snapped: boolean;
}
export interface WindowCapabilities {
  platform: Platform;
  osBuild: number | null;          // Windows build (e.g. 26200) or macOS major (e.g. 26)
  nativeGlass: boolean;            // OS-level background blur available
  glassBackends: GlassBackend[];
  cornerRadius: number;            // px to use for CSS ring/clip when NOT maximized
  cornersBy: 'dwm' | 'macos' | 'csd' | 'none';
  controls: 'custom' | 'traffic-lights';
}
export interface SystemTheme {
  dark: boolean;
  reducedTransparency: boolean;
  forcedColors: boolean;
}
export const DEFAULT_APPEARANCE: AppearanceSettings = {
  mode: 'colorful',
  winGlassMaterial: 'acrylic',
  raceGlow: false,
};
```

### 7.2 `src/main/window/platform.ts`

```ts
import os from 'node:os';
import type { GlassBackend, WindowCapabilities } from '@shared/ipc';

export const WIN11_21H2 = 22000; // DWM rounded corners, DWMWA_BORDER_COLOR
export const WIN11_22H2 = 22621; // DWMWA_SYSTEMBACKDROP_TYPE (setBackgroundMaterial)

export function windowsBuild(): number | null {
  if (process.platform !== 'win32') return null;
  const build = Number.parseInt(os.release().split('.')[2] ?? '', 10); // "10.0.26200"
  return Number.isFinite(build) ? build : null;
}

export function macMajor(): number | null {
  if (process.platform !== 'darwin') return null;
  return Number.parseInt(process.getSystemVersion().split('.')[0] ?? '', 10) || null; // "26.0.1"
}

export function getCapabilities(): WindowCapabilities {
  if (process.platform === 'win32') {
    const build = windowsBuild() ?? 0;
    const materials = build >= WIN11_22H2;
    const backends: GlassBackend[] = materials ? ['win-acrylic', 'win-mica', 'css'] : ['css'];
    return {
      platform: 'win32', osBuild: build, nativeGlass: materials, glassBackends: backends,
      cornerRadius: build >= WIN11_21H2 ? 8 : 0, // Win11 top-level window radius = 8px (Fluent geometry)
      cornersBy: build >= WIN11_21H2 ? 'dwm' : 'none', controls: 'custom',
    };
  }
  if (process.platform === 'darwin') {
    const major = macMajor() ?? 13;
    return {
      platform: 'darwin', osBuild: major, nativeGlass: true, glassBackends: ['mac-vibrancy', 'css'],
      // Electron masks vibrancy with a 9pt radius; Tahoe (26) windows use larger, window-type-dependent
      // radii. Tune by screenshot. [unverified exact values]
      cornerRadius: major >= 26 ? 14 : 10,
      cornersBy: 'macos', controls: 'traffic-lights',
    };
  }
  return {
    platform: 'linux', osBuild: null, nativeGlass: false, glassBackends: ['css'],
    cornerRadius: 12, // Electron 44 CSD default radius - tune by screenshot [unverified]
    cornersBy: 'csd', controls: 'custom',
  };
}
```

### 7.3 `src/main/window/createMainWindow.ts` (the recommended window)

```ts
import { app, BrowserWindow, nativeTheme, type BrowserWindowConstructorOptions } from 'electron';
import { join } from 'node:path';
import type { AppearanceSettings } from '@shared/ipc';
import { getCapabilities } from './platform';

/** Opaque base painted by the OS before the first frame. Deep indigo, matches the aurora's darkest stop. */
export const COLORFUL_BASE = '#0B0820';
/** Native 1px DWM border tint (Win11). Violet, never orange. */
export const BORDER_COLORFUL = '#7C5CFF';
export const BORDER_GLASS = '#C9C3E6';

export const RENDERER_DEV_URL = process.env['ELECTRON_RENDERER_URL'];
export const RENDERER_PROD_URL = 'app://bundle/index.html';

export function createMainWindow(appearance: AppearanceSettings): BrowserWindow {
  const caps = getCapabilities();
  const glassAtStart = appearance.mode === 'glass' && caps.nativeGlass && !nativeTheme.prefersReducedTransparency;

  nativeTheme.themeSource = 'dark'; // dark acrylic/vibrancy tint + dark native scrollbars/menus

  const common: BrowserWindowConstructorOptions = {
    name: 'main',                    // required for windowStatePersistence; must be unique among live windows
    windowStatePersistence: true,    // Electron 44 (experimental): bounds + maximized/fullscreen
    width: 1280,
    height: 820,
    minWidth: 860,
    minHeight: 560,
    show: false,                     // show on ready-to-show to avoid a blank/white first frame
    title: 'AI IDE',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'), // CJS bundle (see electron.vite.config.ts)
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: true,
      devTools: !app.isPackaged,
    },
  };

  let platform: BrowserWindowConstructorOptions;
  if (process.platform === 'win32') {
    platform = {
      frame: false,          // frameless; thickFrame stays true => DWM corners/shadow/snap/resize
      roundedCorners: true,  // DWMWCP_ROUND on Win11 (no effect on Win10)
      // NEVER transparent:true here (see report section 2).
      ...(glassAtStart
        ? { backgroundMaterial: appearance.winGlassMaterial }   // omit backgroundColor => transparent page bg
        : { backgroundColor: COLORFUL_BASE }),                  // do NOT pass backgroundMaterial at all
      accentColor: glassAtStart ? BORDER_GLASS : BORDER_COLORFUL, // DWMWA_BORDER_COLOR
    };
  } else if (process.platform === 'darwin') {
    platform = {
      titleBarStyle: 'hidden',             // keeps native rounded corners + shadow + traffic lights
      trafficLightPosition: { x: 16, y: 14 },
      vibrancy: 'under-window',            // MUST be set at creation for runtime toggling to work
      visualEffectState: 'active',         // keep glass when the window is inactive
      // no backgroundColor: vibrancy makes Electron use a transparent page background
    };
  } else {
    platform = {
      frame: false,                        // Electron 44: CSD rounded corners + shadow by default
      backgroundColor: COLORFUL_BASE,
    };
  }

  const win = new BrowserWindow({ ...common, ...platform });

  if (process.platform === 'darwin' && !glassAtStart) win.setVibrancy(null); // colorful: no blur view

  win.once('ready-to-show', () => win.show());

  if (!app.isPackaged && RENDERER_DEV_URL) {
    void win.loadURL(RENDERER_DEV_URL);
    // Docked DevTools breaks transparency; always detach.
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    void win.loadURL(RENDERER_PROD_URL);
  }
  return win;
}
```

Notes:
- `windowStatePersistence` restores bounds and maximized state *before* `ready-to-show`. Listen for `persisted-state-restored` if you need to know. To recover from a bad saved state (for example a monitor was removed and the user is stuck), expose "Reset window position", which calls `BrowserWindow.clearPersistedState('main')` and relaunches.
- On Windows and Linux, call `Menu.setApplicationMenu(null)` to remove the default menu. That kills the default Ctrl+R reload and the Ctrl+Shift+I DevTools accelerators in production. **On macOS keep a minimal app menu with an Edit submenu** (`role: 'editMenu'`), or Cmd+C, Cmd+V, and Cmd+A stop working.
- Add an app setting "Disable GPU acceleration (restart)" that calls `app.disableHardwareAcceleration()` before `ready` on next launch. It is the field-proven fix for black-instead-of-transparent GPU bugs (#40515).

### 7.4 `src/main/window/appearance.ts`

```ts
import { BrowserWindow, nativeTheme } from 'electron';
import type { AppearanceSettings, AppliedAppearance } from '@shared/ipc';
import { getCapabilities } from './platform';
import { BORDER_COLORFUL, BORDER_GLASS, COLORFUL_BASE } from './createMainWindow';

export function applyAppearance(win: BrowserWindow, s: AppearanceSettings): AppliedAppearance {
  const caps = getCapabilities();
  const wantGlass = s.mode === 'glass' && !nativeTheme.prefersReducedTransparency && !nativeTheme.inForcedColorsMode;

  if (process.platform === 'win32') {
    if (wantGlass && caps.nativeGlass) {
      win.setBackgroundMaterial(s.winGlassMaterial);   // Electron also sets bg -> #00000000
      win.setAccentColor(BORDER_GLASS);
      return { ...s, backend: s.winGlassMaterial === 'mica' ? 'win-mica' : 'win-acrylic' };
    }
    if (caps.nativeGlass) {
      win.setBackgroundMaterial('none');               // Electron resets bg to #FFFFFF here...
    }
    win.setBackgroundColor(COLORFUL_BASE);             // ...so always re-apply the base immediately.
    win.setAccentColor(BORDER_COLORFUL);
    return { ...s, backend: wantGlass ? 'css' : 'opaque' };
  }

  if (process.platform === 'darwin') {
    // Works because the window was created with `vibrancy` (translucent widget from birth).
    win.setVibrancy(wantGlass ? 'under-window' : null, { animationDuration: 180 });
    return { ...s, backend: wantGlass ? 'mac-vibrancy' : 'opaque' };
  }

  // Linux: CSS only (faux glass). Background stays opaque.
  return { ...s, backend: wantGlass ? 'css' : 'opaque' };
}
```

The renderer must sequence the cross-fade as in section 4. If the order is reversed, users see a white or black flash for one frame on Windows.

### 7.5 `src/main/window/ipc.ts`

```ts
import { app, BrowserWindow, ipcMain, nativeTheme, shell,
  type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { IPC, type AppearanceSettings, type AppliedAppearance, type SystemTheme, type WindowState } from '@shared/ipc';
import { getCapabilities } from './platform';
import { applyAppearance } from './appearance';
import { RENDERER_DEV_URL } from './createMainWindow';

export interface AppearanceStore {
  get(): AppearanceSettings;
  set(next: AppearanceSettings): void;
}

/** Only our own top-level renderer may call privileged IPC. */
function isTrustedSender(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = e.senderFrame;
  if (!frame || frame.parent) return false;          // top frame only (no iframes)
  let url: URL;
  try { url = new URL(frame.url); } catch { return false; }
  if (app.isPackaged || !RENDERER_DEV_URL) {
    // NOTE: Node's WHATWG URL reports origin "null" for custom schemes -> compare protocol+host.
    return url.protocol === 'app:' && url.host === 'bundle';
  }
  return url.origin === new URL(RENDERER_DEV_URL).origin;
}

function winOf(e: IpcMainEvent | IpcMainInvokeEvent): BrowserWindow | null {
  return isTrustedSender(e) ? BrowserWindow.fromWebContents(e.sender) : null;
}

export function readWindowState(win: BrowserWindow): WindowState {
  return {
    maximized: win.isMaximized(),
    fullscreen: win.isFullScreen(),
    focused: win.isFocused(),
    snapped: process.platform === 'win32' ? win.isSnapped() : false,
  };
}

export function readSystemTheme(): SystemTheme {
  return {
    dark: nativeTheme.shouldUseDarkColors,
    reducedTransparency: nativeTheme.prefersReducedTransparency,
    forcedColors: process.platform === 'win32' ? nativeTheme.inForcedColorsMode : false,
  };
}

export function registerWindowIpc(store: AppearanceStore): void {
  ipcMain.on(IPC.winMinimize, (e) => winOf(e)?.minimize());
  ipcMain.on(IPC.winClose, (e) => winOf(e)?.close());

  ipcMain.handle(IPC.winToggleMaximize, (e) => {
    const win = winOf(e);
    if (!win) throw new Error('untrusted sender');
    if (win.isMaximized()) win.unmaximize(); else win.maximize();
    return readWindowState(win);
  });
  ipcMain.handle(IPC.winGetState, (e) => {
    const win = winOf(e);
    if (!win) throw new Error('untrusted sender');
    return readWindowState(win);
  });
  ipcMain.handle(IPC.winGetCapabilities, (e) => {
    if (!isTrustedSender(e)) throw new Error('untrusted sender');
    return getCapabilities();
  });

  ipcMain.handle(IPC.appearanceGet, (e): AppliedAppearance => {
    const win = winOf(e);
    if (!win) throw new Error('untrusted sender');
    return applyAppearance(win, store.get());
  });
  ipcMain.handle(IPC.appearanceSet, (e, patch: unknown): AppliedAppearance => {
    const win = winOf(e);
    if (!win) throw new Error('untrusted sender');
    const next = { ...store.get(), ...sanitizeAppearance(patch) };
    store.set(next);
    const applied = applyAppearance(win, next);
    for (const w of BrowserWindow.getAllWindows()) {
      if (w !== win && !w.isDestroyed()) {
        w.webContents.send(IPC.appearanceChanged, applyAppearance(w, next));
      }
    }
    return applied;
  });

  ipcMain.handle(IPC.shellOpenExternal, async (e, raw: unknown) => {
    if (!isTrustedSender(e) || typeof raw !== 'string') return false;
    return openExternalSafely(raw);
  });
}

function sanitizeAppearance(p: unknown): Partial<AppearanceSettings> {
  if (typeof p !== 'object' || p === null) return {};
  const o = p as Record<string, unknown>;
  const out: Partial<AppearanceSettings> = {};
  if (o.mode === 'colorful' || o.mode === 'glass') out.mode = o.mode;
  if (o.winGlassMaterial === 'acrylic' || o.winGlassMaterial === 'mica') out.winGlassMaterial = o.winGlassMaterial;
  if (typeof o.raceGlow === 'boolean') out.raceGlow = o.raceGlow;
  return out;
}

export async function openExternalSafely(raw: string): Promise<boolean> {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) return false;
  await shell.openExternal(url.toString());
  return true;
}

/** Push state to the renderer whenever chrome-relevant state changes. */
export function wireWindowState(win: BrowserWindow, store: AppearanceStore): void {
  const push = () => { if (!win.isDestroyed()) win.webContents.send(IPC.winState, readWindowState(win)); };
  const events = ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen',
    'focus', 'blur', 'restore', 'resized', 'moved'] as const;
  // Cast: BrowserWindow.on is overloaded per literal; all of these take a no-arg listener.
  for (const ev of events) win.on(ev as 'maximize', push);

  const onTheme = () => {
    if (win.isDestroyed()) return;
    win.webContents.send(IPC.systemThemeChanged, readSystemTheme());
    // Reduced-transparency / high-contrast toggled at OS level -> re-evaluate native material.
    win.webContents.send(IPC.appearanceChanged, applyAppearance(win, store.get()));
  };
  nativeTheme.on('updated', onTheme);
  win.on('closed', () => nativeTheme.off('updated', onTheme));
}
```

### 7.6 `src/main/security.ts` and `src/main/index.ts` (protocol, CSP, navigation, permissions)

```ts
// src/main/security.ts
import { app, session, type WebContents } from 'electron';
import { openExternalSafely } from './window/ipc';
import { RENDERER_DEV_URL } from './window/createMainWindow';

const PROD_CSP = [
  "default-src 'none'",
  "script-src 'self'",                 // add 'wasm-unsafe-eval' only if you ship WASM (e.g. Shiki/oniguruma)
  "style-src 'self' 'unsafe-inline'",  // React style={{}} uses CSSOM (allowed anyway); libs may inject <style>
  "img-src 'self' data: blob:",
  "font-src 'self' data:",             // bundle fonts locally (no Google Fonts at runtime)
  "connect-src 'self'",                // LLM calls happen in MAIN, not the renderer
  "worker-src 'self' blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function devCsp(): string {
  const dev = new URL(RENDERER_DEV_URL ?? 'http://localhost:5173');
  return [
    "default-src 'none'",
    // @vitejs/plugin-react injects its React-Refresh preamble as an INLINE <script type="module">
    // via a normal-order transformIndexHtml hook, which runs AFTER Vite's inline-script proxying
    // (verified in vite@7.3.7 createDevHtmlTransformFn). So dev needs 'unsafe-inline' (or a nonce
    // via Vite `html.cspNonce`). Never ship this policy.
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ws://${dev.host} ${dev.origin}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
  ].join('; ');
}

export function installSecurity(): void {
  const csp = app.isPackaged ? PROD_CSP : devCsp();
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const isDoc = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
    if (!isDoc) return callback({});
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
  });

  // Deny every permission except the few the app actually needs.
  const allowed = new Set(['clipboard-sanitized-write', 'notifications', 'fullscreen']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));

  app.on('web-contents-created', (_e, contents: WebContents) => {
    contents.on('will-navigate', (event) => {
      const target = event.url;
      const ok = app.isPackaged ? target.startsWith('app://bundle/')
        : !!RENDERER_DEV_URL && target.startsWith(RENDERER_DEV_URL);
      if (!ok) { event.preventDefault(); void openExternalSafely(target); }
    });
    contents.setWindowOpenHandler(({ url }) => { void openExternalSafely(url); return { action: 'deny' }; });
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
}
```

```ts
// src/main/index.ts (essentials)
import { app, BrowserWindow, Menu, net, protocol } from 'electron';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMainWindow } from './window/createMainWindow';
import { registerWindowIpc, wireWindowState } from './window/ipc';
import { installSecurity } from './security';
import { createJsonAppearanceStore } from './settings'; // your persistence (userData/settings.json)

app.enableSandbox(); // force sandbox for every renderer, before ready
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
]); // must run before 'ready', only once

if (!app.requestSingleInstanceLock()) app.quit();

app.whenReady().then(() => {
  const rendererRoot = join(__dirname, '../renderer'); // out/renderer (inside app.asar when packaged)

  // Electron >= 44.6: zero-JS file serving with per-route headers. Fallback: protocol.handle.
  const p = protocol as typeof protocol & { registerSource?: (s: string, src: unknown) => void };
  if (typeof p.registerSource === 'function') {
    p.registerSource('app', { routes: [{ match: { host: 'bundle' }, source: { type: 'directory', root: rendererRoot } }] });
  } else {
    protocol.handle('app', (req) => {
      const { host, pathname } = new URL(req.url);
      if (host !== 'bundle') return new Response('not found', { status: 404 });
      const file = resolve(rendererRoot, '.' + decodeURIComponent(pathname));
      const rel = relative(rendererRoot, file);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return new Response('bad', { status: 400 });
      return net.fetch(pathToFileURL(file).toString());
    });
  }

  installSecurity();
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  // macOS: Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]))

  const store = createJsonAppearanceStore();
  registerWindowIpc(store);
  const win = createMainWindow(store.get());
  wireWindowState(win, store);
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) { /* recreate */ } });
```

The cast on `protocol.registerSource` keeps the code compiling if `@types` lag behind. Once the 44.6+ typings ship it, call it directly.

### 7.7 `src/preload/index.ts` and `index.d.ts`

```ts
// src/preload/index.ts  -- sandboxed: only 'electron' (contextBridge, ipcRenderer, webUtils, ...) + events/timers/url
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { IPC, type AppearanceSettings, type AppliedAppearance, type SystemTheme,
  type WindowCapabilities, type WindowState } from '../shared/ipc';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T) => cb(payload); // never leak the event object
  ipcRenderer.on(channel, listener);
  return () => { ipcRenderer.removeListener(channel, listener); };
}

const api = {
  platform: process.platform as 'win32' | 'darwin' | 'linux',
  window: {
    minimize: (): void => ipcRenderer.send(IPC.winMinimize),
    toggleMaximize: (): Promise<WindowState> => ipcRenderer.invoke(IPC.winToggleMaximize),
    close: (): void => ipcRenderer.send(IPC.winClose),
    getState: (): Promise<WindowState> => ipcRenderer.invoke(IPC.winGetState),
    getCapabilities: (): Promise<WindowCapabilities> => ipcRenderer.invoke(IPC.winGetCapabilities),
    onState: (cb: (s: WindowState) => void) => subscribe(IPC.winState, cb),
  },
  appearance: {
    get: (): Promise<AppliedAppearance> => ipcRenderer.invoke(IPC.appearanceGet),
    set: (patch: Partial<AppearanceSettings>): Promise<AppliedAppearance> => ipcRenderer.invoke(IPC.appearanceSet, patch),
    onChanged: (cb: (a: AppliedAppearance) => void) => subscribe(IPC.appearanceChanged, cb),
    onSystemTheme: (cb: (t: SystemTheme) => void) => subscribe(IPC.systemThemeChanged, cb),
  },
  shell: {
    openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke(IPC.shellOpenExternal, url),
  },
  files: {
    /** For drag-and-drop into the composer (File.path was removed in Electron 32). */
    getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  },
} as const;

contextBridge.exposeInMainWorld('api', api);
export type AppApi = typeof api;
```

```ts
// src/preload/index.d.ts
import type { AppApi } from './index';
declare global { interface Window { api: AppApi } }
export {};
```

### 7.8 Renderer: chrome hook, title bar, glow, CSS

```ts
// src/renderer/src/chrome/useWindowChrome.ts
import { useEffect, useState } from 'react';
import type { AppliedAppearance, WindowCapabilities, WindowState } from '@shared/ipc';

export function useWindowChrome() {
  const [caps, setCaps] = useState<WindowCapabilities | null>(null);
  const [state, setState] = useState<WindowState>({ maximized: false, fullscreen: false, focused: true, snapped: false });
  const [appearance, setAppearance] = useState<AppliedAppearance | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.platform = window.api.platform;
    void window.api.window.getCapabilities().then(setCaps);
    void window.api.window.getState().then(setState);
    void window.api.appearance.get().then(setAppearance);
    const offState = window.api.window.onState(setState);
    const offApp = window.api.appearance.onChanged(setAppearance);
    return () => { offState(); offApp(); };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const squared = state.maximized || state.fullscreen || state.snapped;
    root.dataset.maximized = String(state.maximized);
    root.dataset.windowActive = String(state.focused);
    root.style.setProperty('--window-radius', `${squared || !caps ? 0 : caps.cornerRadius}px`);
    if (appearance) {
      root.dataset.appearance = appearance.mode;
      root.dataset.glassBackend = appearance.backend;
    }
  }, [state, caps, appearance]);

  return { caps, state, appearance, setAppearance };
}

/** Liquid cross-fade that hides native-material switching artifacts (see report section 4). */
export async function switchAppearanceMode(mode: 'colorful' | 'glass'): Promise<AppliedAppearance> {
  const root = document.documentElement;
  const aurora = document.querySelector<HTMLElement>('.aurora');
  if (mode === 'glass') {
    const applied = await window.api.appearance.set({ mode });   // 1. native material behind opaque aurora
    root.dataset.glassBackend = applied.backend;
    root.dataset.appearance = 'glass';                           // 2. aurora fades out (CSS)
    return applied;
  }
  root.dataset.appearance = 'colorful';                          // 1. aurora fades in, covers window
  if (aurora) await waitTransition(aurora, 500);
  const applied = await window.api.appearance.set({ mode });     // 2. drop native material safely
  root.dataset.glassBackend = applied.backend;
  return applied;
}

function waitTransition(el: HTMLElement, timeoutMs: number): Promise<void> {
  return new Promise((done) => {
    const t = window.setTimeout(done, timeoutMs);
    el.addEventListener('transitionend', () => { window.clearTimeout(t); done(); }, { once: true });
  });
}
```

```tsx
// src/renderer/src/chrome/TitleBar.tsx
import type { WindowState } from '@shared/ipc';

export function TitleBar({ state, title }: { state: WindowState; title: string }) {
  const isMac = window.api.platform === 'darwin';
  return (
    <header className="titlebar" /* drag region; double-click maximizes natively on Win (opaque window) */>
      <div className="titlebar__title">{title}</div>
      {!isMac && (
        <div className="titlebar__controls">
          <button className="wc" aria-label="Minimize" onClick={() => window.api.window.minimize()}>
            <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1 5h8" /></svg>
          </button>
          <button className="wc" aria-label={state.maximized ? 'Restore' : 'Maximize'}
                  onClick={() => void window.api.window.toggleMaximize()}>
            {state.maximized
              ? <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1h6v6M1 3h6v6H1z" /></svg>
              : <svg viewBox="0 0 10 10" aria-hidden="true"><rect x="1" y="1" width="8" height="8" /></svg>}
          </button>
          <button className="wc wc--close" aria-label="Close" onClick={() => window.api.window.close()}>
            <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1 1l8 8M9 1l-8 8" /></svg>
          </button>
        </div>
      )}
    </header>
  );
}
```

```tsx
// src/renderer/src/chrome/RaceGlow.tsx  -- uniform-speed comet around the rounded window edge
import { useEffect, useRef } from 'react';

export function RaceGlow({ enabled, radius }: { enabled: boolean; radius: number }) {
  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !enabled) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    let anims: Animation[] = [];

    const build = () => {
      anims.forEach((a) => a.cancel());
      const w = svg.clientWidth - 2, h = svg.clientHeight - 2;  // rect inset by 1px stroke
      const r = Math.min(radius, w / 2, h / 2);
      const perimeter = 2 * (w + h - 4 * r) + 2 * Math.PI * r;
      const comets = Array.from(svg.querySelectorAll<SVGRectElement>('.race__comet'));
      anims = comets.map((el, i) => {
        const len = i === 0 ? perimeter * 0.12 : perimeter * 0.05;   // head + bright core
        el.style.strokeDasharray = `${len} ${perimeter - len}`;
        return el.animate(
          [{ strokeDashoffset: 0 }, { strokeDashoffset: -perimeter }],
          { duration: 7000, iterations: Infinity, delay: i * -60 },
        );
      });
      if (reduce.matches) anims.forEach((a) => a.pause());
    };

    const ro = new ResizeObserver(build);
    ro.observe(svg);
    const onVis = () => anims.forEach((a) =>
      document.hidden || document.documentElement.dataset.windowActive === 'false' || reduce.matches ? a.pause() : a.play());
    document.addEventListener('visibilitychange', onVis);
    const mo = new MutationObserver(onVis);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-window-active'] });
    return () => { ro.disconnect(); mo.disconnect(); document.removeEventListener('visibilitychange', onVis); anims.forEach((a) => a.cancel()); };
  }, [enabled, radius]);

  if (!enabled) return null;
  return (
    <svg ref={svgRef} className="race" aria-hidden="true">
      <rect className="race__track" x="1" y="1" rx={radius} ry={radius} />
      <rect className="race__comet race__comet--tail" x="1" y="1" rx={radius} ry={radius} />
      <rect className="race__comet race__comet--core" x="1" y="1" rx={radius} ry={radius} />
    </svg>
  );
}
```

```css
/* src/renderer/src/styles/chrome.css */
html, body, #root { height: 100%; margin: 0; background: transparent; overflow: hidden; }

/* --- tokens (final palette lives in the design report; NO orange/amber/beige) --- */
:root {
  --c-violet: #7C5CFF; --c-magenta: #FF4FD8; --c-blue: #4F7BFF; --c-cyan: #2EE6FF;
  --base: #0B0820;            /* must equal COLORFUL_BASE in main */
  --window-radius: 8px;       /* overwritten from main-process capabilities */
  --titlebar-h: 40px;
}

/* --- colorful layer: opaque, full-bleed, fades for glass --- */
.aurora {
  position: fixed; inset: 0; z-index: 0; background: var(--base);
  border-radius: var(--window-radius);           /* matters on Linux CSD / transparent variants */
  transition: opacity 420ms cubic-bezier(.2,.8,.2,1), visibility 0s linear 0s;
}
:root[data-appearance="glass"] .aurora {
  opacity: 0; visibility: hidden;                 /* hidden => stops painting (cheaper than opacity:0) */
  transition: opacity 420ms cubic-bezier(.2,.8,.2,1), visibility 0s linear 420ms;
}
:root[data-appearance="glass"] .aurora * { animation-play-state: paused; }

/* --- glass surfaces --- */
.app-shell { position: relative; z-index: 1; height: 100%; display: grid; }
/* real OS blur behind: keep a neutral tint so text stays legible even if the backdrop turns solid/black (#48031) */
:root[data-appearance="glass"]:is([data-glass-backend="win-acrylic"],[data-glass-backend="win-mica"],[data-glass-backend="mac-vibrancy"]) .app-shell {
  background: rgba(14, 14, 20, 0.28);
}
/* no OS blur available: opaque neutral "faux glass" */
:root[data-appearance="glass"][data-glass-backend="css"] .app-shell {
  background: radial-gradient(120% 80% at 20% 0%, rgba(255,255,255,.06), transparent 60%), #15151c;
}
:root[data-appearance="glass"][data-window-active="false"] .app-shell { background: rgba(18, 18, 24, 0.55); }
@media (prefers-reduced-transparency: reduce) { :root[data-appearance="glass"] .app-shell { background: #15151c; } }

/* --- title bar & drag regions --- */
.titlebar {
  height: var(--titlebar-h); display: flex; align-items: center; justify-content: space-between;
  -webkit-app-region: drag; app-region: drag; user-select: none;
}
.titlebar :is(button, a, input, textarea, select, [role="button"], [contenteditable], .no-drag) {
  -webkit-app-region: no-drag; app-region: no-drag;
}
:root[data-platform="darwin"] .titlebar { padding-left: 84px; }       /* traffic lights */
.titlebar__controls { display: flex; height: 100%; }
.wc { width: 46px; height: 100%; border: 0; background: transparent; color: rgba(255,255,255,.85); }
.wc svg { width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 1; }
.wc:hover { background: rgba(255,255,255,.08); }
.wc--close:hover { background: #E81123; color: #fff; }                 /* Windows-convention close red */
/* the top-right control must reach the window's rounded corner */
.titlebar__controls .wc:last-child { border-top-right-radius: var(--window-radius); }

/* Popovers/menus/modals that overlap the title bar MUST be no-drag or clicks fall through to the drag region. */
.popover, .menu, .modal-backdrop { -webkit-app-region: no-drag; app-region: no-drag; }

/* --- racing glow --- */
.race { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 2147483000; overflow: visible; }
.race rect { width: calc(100% - 2px); height: calc(100% - 2px); fill: none; stroke-width: 2; stroke-linecap: round; }
.race__track { stroke: rgba(124, 92, 255, 0.18); }
.race__comet--tail { stroke: var(--c-violet); filter: drop-shadow(0 0 4px var(--c-violet)) drop-shadow(0 0 12px var(--c-magenta)); }
.race__comet--core { stroke: var(--c-cyan); filter: drop-shadow(0 0 6px var(--c-cyan)); }
:root[data-appearance="glass"] .race__comet--tail { stroke: rgba(255,255,255,.85); filter: drop-shadow(0 0 8px rgba(255,255,255,.6)); }
:root[data-appearance="glass"] .race__comet--core { stroke: #fff; }
:root[data-appearance="glass"] .race__track { stroke: rgba(255,255,255,.10); }
```

Glow notes:
- In an opaque window the glow can only bloom **inward**. Pixels outside the window do not exist.
- On Windows 11 the 1 px DWM border sits on the outermost pixel. `setAccentColor` tints it to blend with the ring.
- The SVG `drop-shadow` is not clipped because no mask is involved. A CSS conic-gradient ring with `mask-composite: exclude` is the alternative, but its speed is non-uniform on non-square windows, and its `filter` is clipped by its own mask.
- The `stroke-dashoffset` animation repaints a thin layer. Paused when inactive, the cost is negligible.

### 7.9 Optional: graceful window recreation (only for the transparent "floating"/Linux see-through variants)

```ts
import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';

/** Swap the main window for one with different construction-only options (e.g. `transparent`). */
export async function recreateWindow(old: BrowserWindow, opts: BrowserWindowConstructorOptions): Promise<BrowserWindow> {
  const bounds = old.getNormalBounds();
  const wasMaximized = old.isMaximized();
  const url = old.webContents.getURL();
  old.webContents.send('app:before-recreate');          // renderer flushes drafts/UI state (localStorage or IPC)

  const next = new BrowserWindow({
    ...opts,
    ...bounds,
    show: false,
    // `name` must be unique while the old window lives -> alternate names or disable persistence here.
    name: old.webContents.id % 2 ? 'main-b' : 'main-a',
    windowStatePersistence: false,
  });
  const ready = new Promise<void>((r) => next.once('ready-to-show', () => r()));
  await next.loadURL(url);
  await ready;
  if (wasMaximized) next.maximize();
  next.show();                                          // show new first ...
  old.destroy();                                        // ... then drop old => no empty-desktop flash
  return next;                                          // remember to wireWindowState(next, store)
}
```

Chats and settings already live in the main process (DB and JSON), so the new renderer simply rehydrates. Only transient UI state (scroll position, draft text) needs `app:before-recreate`.

---

## 8. Custom title bar: details and gotchas

- **Drag regions** use `app-region: drag` (write both the `-webkit-` and the unprefixed form). Drag regions swallow **all** pointer events, so every interactive child must be `no-drag`. Text inside drag regions should be `user-select: none`. Debug with `ELECTRON_DEBUG_DRAGGABLE_REGIONS=1` (44.3.0+).
- **Overlays:** a dropdown, menu, toast, or modal that is painted over a drag region still loses clicks to the drag region unless it is marked `no-drag` (CSS above).
- **Double-click to maximize:** on the recommended opaque frameless Windows window, the drag region behaves like `HTCAPTION`, so double-click maximizes or restores natively. This was fixed back in Electron 18 and backported to 15-17. On **transparent** windows it is disabled by design, along with the system-menu maximize (PR #28207). Never use a JS `dblclick` handler: drag regions do not deliver DOM events.
- **Right-click on a drag region** opens the Windows system menu (Restore, Move, Size, Minimize, Maximize, Close). Keep it; it is native-feeling. Suppress it with `win.on('system-context-menu', e => e.preventDefault())` if needed. Do not attach custom context menus to drag areas.
- **Snap Layouts flyout** (hovering the maximize button) only appears for the native caption button. With custom HTML buttons it is lost. Win+Z, drag-to-edge snapping, and Win+Arrow still work because the window keeps `WS_THICKFRAME`.
- **Window Controls Overlay alternative:** `titleBarStyle: 'hidden'` plus `titleBarOverlay: { color: '#00000000', symbolColor: '#EDE9FE', height: 40 }`.
  - Pros: native buttons, Snap Layouts, correct accessibility.
  - Cons: system-gray hover states don't match the liquid design, the area under the overlay is unusable, and there are reports of WCO plus material maximize problems (#41824, Hermes #94319).
  - Electron 44 fixed `titleBarOverlay.color = rgba(0,0,0,0)` falling back to the default color.
  - Use `env(titlebar-area-x/width/height)` CSS variables to lay out around it.
  - **Recommendation:** custom buttons in v1; keep WCO as a possible setting.
- **macOS:** `titleBarStyle: 'hidden'` plus `trafficLightPosition`. Leave about 84 px of left padding. In fullscreen the lights hide, so drop the padding on `enter-full-screen`. `win.setWindowButtonVisibility(false)` exists if a fully custom look is ever wanted.
- **Corners when maximized or snapped:** DWM does not round maximized or snapped windows. Set `--window-radius: 0` from `win:state` (`maximized || snapped || fullscreen`).
- **State to persist:** bounds and maximized/fullscreen state are handled by `windowStatePersistence`. Appearance settings (`mode`, `winGlassMaterial`, `raceGlow`) live in your own settings JSON in `userData`.

---

## 9. Security baseline for Electron 44 (checklist mapped to this app)

| # (Electron checklist) | Do this | Why / Electron 44 specifics |
|---|---|---|
| 2, 3, 4 | `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, plus `app.enableSandbox()` | These are defaults since 5, 12, and 20, **but the electron-vite scaffold sets `sandbox: false`**. A sandboxed preload can only `require('electron')` (contextBridge, ipcRenderer, nativeImage, webFrame, webUtils, crashReporter), `events`, `timers`, and `url`. |
| 20 | Expose **one function per channel**. Never expose `ipcRenderer` or the toolkit's `electronAPI`. Strip the `event` arg in listeners. | `@electron-toolkit/preload` exposes generic `send/invoke/on`, so do not use it. |
| 17 | Validate `event.senderFrame` (top frame, origin `app://bundle` or the dev server) on every handler | Custom schemes have `URL.origin === "null"` in Node, so compare `protocol` plus `host` |
| 7 | CSP from main via `onHeadersReceived`: strict in prod; dev adds `'unsafe-inline'` for the React Refresh preamble and the `ws://localhost` HMR socket | Section 7.6. Keep the meta CSP out of `index.html`, or it will conflict with the dev policy (both policies are enforced). |
| 18 | Serve from `app://bundle` (`protocol.registerSource` 44.6+, else `protocol.handle` with a traversal check). Then set the fuse `grantFileProtocolExtraPrivileges: false`. | Avoids `file://` ambient privileges |
| 13, 14, 15 | Block `will-navigate` to foreign URLs, deny `window.open`, and route links to `shell.openExternal` only for `https:`, `http:`, or `mailto:` | Model output will contain links; never pass arbitrary schemes (`file:`, `ms-*:`, `smb:` can execute things) |
| 5 | `setPermissionRequestHandler` and `setPermissionCheckHandler`: allow only `clipboard-sanitized-write`, `notifications`, `fullscreen` | Electron auto-grants everything if no handler is set. The `clipboard` module is no longer available to renderers in 44. |
| 6, 8, 9, 10 | Never set `webSecurity: false`, `allowRunningInsecureContent`, `experimentalFeatures`, or `enableBlinkFeatures` | |
| 11, 12 | `webviewTag: false`, plus `will-attach-webview` set to `preventDefault` | |
| 19 | Fuses via electron-builder `electronFuses` (section 11) | `runAsNode: false` **breaks `child_process.fork`**. Run agent tools and MCP servers with `utilityProcess.fork` or `child_process.spawn` of real binaries. |
| 16 | Stay on the latest 44.x (Chromium security backports ship roughly every 1-2 weeks) | 44.6 and 44.7 were mostly security backports |

### API-key storage with `safeStorage` (main process only)

- Platform behavior:
  - **Windows:** DPAPI. Protects against other OS users, **not** against other apps running as the same user.
  - **macOS:** Keychain. Protects against other apps as well. The app must be code-signed consistently, or Keychain re-prompts after updates.
  - **Linux:** kwallet, gnome-libsecret, or the async portal, or a `basic_text` fallback that is **effectively plaintext**.
- Prefer the **async API**. The sync API "may be deprecated". The async API supports key rotation (`shouldReEncrypt`) and temporary unavailability.
- Call it only after `ready`.
- Never send decrypted keys to the renderer. The renderer gets `{ hasKey: true, last4 }`, and the main process makes the provider HTTP calls.

```ts
// src/main/secrets.ts
import { app, safeStorage } from 'electron';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

type Vault = Record<string, string>; // providerId -> base64(ciphertext)
const vaultPath = () => join(app.getPath('userData'), 'secrets.v1.json');

async function readVault(): Promise<Vault> {
  try { return JSON.parse(await fs.readFile(vaultPath(), 'utf8')) as Vault; } catch { return {}; }
}
async function writeVault(v: Vault): Promise<void> {
  const tmp = vaultPath() + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(v), { mode: 0o600 });
  await fs.rename(tmp, vaultPath());
}

export async function encryptionStatus(): Promise<{ available: boolean; weak: boolean }> {
  const available = await safeStorage.isAsyncEncryptionAvailable();
  const weak = process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text';
  return { available, weak }; // UI: warn (or refuse to store) when weak
}

export async function setSecret(id: string, plain: string): Promise<void> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('OS encryption unavailable');
  const v = await readVault();
  v[id] = (await safeStorage.encryptStringAsync(plain)).toString('base64');
  await writeVault(v);
}

export async function getSecret(id: string): Promise<string | null> {
  const blob = (await readVault())[id];
  if (!blob) return null;
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(blob, 'base64'));
  // Docs: shouldReEncrypt => key rotated / stronger key available. Re-encrypt and persist.
  // (The docs' wording "call decryptStringAsync again" is ambiguous; re-encrypting is the safe reading.)
  if (shouldReEncrypt) await setSecret(id, result);
  return result;
}

export async function deleteSecret(id: string): Promise<void> {
  const v = await readVault(); delete v[id]; await writeVault(v);
}
```

Do not mix the sync and async APIs on the same blobs. Pick the async API everywhere.

---

## 10. electron-vite 5 project setup

- electron-vite 5.0.0 was released Dec 7, 2025. It needs Node `^20.19 || >=22.12` and has peer dependency `vite ^5 || ^6 || ^7`. Node 24 and Vite 7.3.7 are fine.
- **v5 breaking changes:**
  - `externalizeDepsPlugin` and `bytecodePlugin` are deprecated. Use `build.externalizeDeps` (on by default) and `build.bytecode`.
  - Function-form config for the nested `main`, `preload`, and `renderer` keys is gone.
  - New option: `build.isolatedEntries` (experimental).
- Default entries: `src/main/{index|main}.ts`, `src/preload/{index|preload}.ts`, `src/renderer/index.html`. Default output: `out/main`, `out/preload`, `out/renderer`. Set `package.json` `"main": "./out/main/index.js"`.
- Main and preload build to **CommonJS** unless `"type": "module"` is set. Keep CJS: sandboxed preloads cannot be ESM. Unsandboxed ESM preloads must be `.mjs`.
- Env prefixes: `MAIN_VITE_*`, `PRELOAD_VITE_*`, `RENDERER_VITE_*`, and `VITE_*`. `.env` files are not loaded automatically for main; use `loadEnv`. In dev, the renderer URL is passed as `process.env.ELECTRON_RENDERER_URL`.

```ts
// electron.vite.config.ts
import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

const shared = { '@shared': resolve('src/shared') };

export default defineConfig({
  main: {
    resolve: { alias: shared },
    // build.externalizeDeps defaults to true: package.json "dependencies" stay external (shipped in node_modules)
  },
  preload: {
    resolve: { alias: shared },
    build: {
      externalizeDeps: false,   // sandboxed preload must be ONE self-contained CJS file
      // isolatedEntries: true,  // only if you add a 2nd preload that shares imports
    },
  },
  renderer: {
    resolve: { alias: { '@renderer': resolve('src/renderer/src'), ...shared } },
    plugins: [react()],
    server: { port: 5173, strictPort: true }, // stable origin for the dev CSP / sender check
  },
});
```

`package.json` (relevant parts; versions per the project decision):

```json
{
  "main": "./out/main/index.js",
  "scripts": {
    "dev": "electron-vite dev",
    "dev:drag": "cross-env ELECTRON_DEBUG_DRAGGABLE_REGIONS=1 electron-vite dev",
    "typecheck:node": "tsc --noEmit -p tsconfig.node.json --composite false",
    "typecheck:web": "tsc --noEmit -p tsconfig.web.json --composite false",
    "typecheck": "npm run typecheck:node && npm run typecheck:web",
    "build": "npm run typecheck && electron-vite build",
    "start": "electron-vite preview",
    "postinstall": "electron-builder install-app-deps",
    "build:unpack": "npm run build && electron-builder --dir",
    "build:win": "npm run build && electron-builder --win",
    "build:mac": "npm run build && electron-builder --mac",
    "build:linux": "npm run build && electron-builder --linux"
  },
  "devDependencies": {
    "electron": "44.7.0",
    "electron-vite": "5.0.0",
    "vite": "7.3.7",
    "@vitejs/plugin-react": "5.2.0",
    "electron-builder": "^26.15.3",
    "typescript": "5.9.3"
  }
}
```

- `tsconfig.node.json`: include `electron.vite.config.*`, `src/main/**/*`, `src/preload/**/*`, `src/shared/**/*`; `"types": ["electron-vite/node"]`; add `paths` for `@shared/*`.
- `tsconfig.web.json`: include `src/renderer/src/**/*`, `src/preload/*.d.ts`, `src/shared/**/*`; `"jsx": "react-jsx"`; `paths` for `@renderer/*` and `@shared/*`.
- Delete the template's meta CSP in `src/renderer/index.html` (main sets the header), or keep it identical to the production policy and accept that dev also needs the header relaxation.
- Remove `@electron-toolkit/preload`. `@electron-toolkit/utils` (`is.dev`, `optimizer.watchWindowShortcuts`) can stay in main.
- The renderer `index.html` must not set any `body` or `html` background, because transparency is required for glass.

---

## 11. electron-builder (Windows basics)

The scaffold's `electron-builder.yml` is the starting point. Changes:

```yaml
appId: dev.aiide.app
productName: AI IDE
directories:
  buildResources: build
  output: dist
files:
  - '!**/.vscode/*'
  - '!src/*'
  - '!electron.vite.config.{js,ts,mjs,cjs}'
  - '!{.eslintcache,eslint.config.mjs,.prettierignore,.prettierrc.yaml,dev-app-update.yml,CHANGELOG.md,README.md}'
  - '!{.env,.env.*,.npmrc,pnpm-lock.yaml}'
  - '!{tsconfig.json,tsconfig.node.json,tsconfig.web.json}'
asar: true
asarUnpack:
  - resources/**
win:
  executableName: ai-ide
  target:
    - target: nsis
      arch: [x64, arm64]          # Electron 44 publishes no ia32
  # Code signing: EITHER signtoolOptions OR azureSignOptions (mutually exclusive)
  # azureSignOptions:
  #   publisherName: "CN=..."
  #   endpoint: https://eus.codesigning.azure.net
  #   certificateProfileName: ...
  #   codeSigningAccountName: ...
nsis:
  oneClick: false
  perMachine: false
  allowToChangeInstallationDirectory: true
  artifactName: ${name}-${version}-${arch}-setup.${ext}
  shortcutName: ${productName}
  uninstallDisplayName: ${productName}
  createDesktopShortcut: always
electronFuses:                     # electron-builder 26 integration (uses @electron/fuses)
  runAsNode: false                 # breaks child_process.fork -> use utilityProcess for agent tools
  enableCookieEncryption: true     # one-way: never turn off later
  enableNodeOptionsEnvironmentVariable: false
  enableNodeCliInspectArguments: false
  enableEmbeddedAsarIntegrityValidation: true   # Windows needs Electron >= 30 (ok)
  onlyLoadAppFromAsar: true
  grantFileProtocolExtraPrivileges: false       # we serve from app://, not file://
npmRebuild: false
```

- Unsigned Windows builds trigger SmartScreen. Azure Trusted Signing (`azureSignOptions`, labeled beta in electron-builder) reads `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET` from the environment.
- Use the `.ico` in `build/` for the Windows icon. The frameless window still uses it for the taskbar.
- Call `app.setAppUserModelId('dev.aiide.app')` (same as `appId`) for notifications and taskbar grouping.

---

## 12. Test checklist (window chrome)

1. **Windows 11 25H2 at 100%, 125%, 150%, and 175% scaling, plus a mixed-DPI dual monitor:**
   - The window does not grow on relaunch (persistence plus PR #50706 reports).
   - No black edges.
   - Maximized glass mode does not bleed onto the other monitor.
2. **Maximize/restore paths in glass mode:** custom button, double-click on the drag region, drag to top, Win+Up/Down, Snap via Win+Z, and minimize then restore from the taskbar. Acrylic must survive each path (#46753 / #41824 class bugs).
3. **Fallbacks:** toggle Energy Saver, Transparency effects off, high contrast, and RDP session. The UI must stay legible: acrylic goes to its solid fallback or black (#48031), and the CSS tint covers it.
4. **Focus loss in glass mode:** acrylic goes solid by design. The inactive tint must look intentional.
5. **Mode switch** 20 times in a row: no white flash, no stuck material, no memory growth.
6. **Race glow:** follows the corner radius; square when maximized or snapped; paused when blurred, hidden, or with reduced motion; GPU usage idle under about 2% when paused.
7. **Windows 10 VM:** square corners, CSS faux glass, everything else works.
8. **macOS 13 and 26:** vibrancy toggles at runtime, traffic-light padding is correct, Cmd+C and Cmd+V work (Edit menu present), and Keychain prompts only once (signed build).
9. **Linux GNOME (Wayland) and KDE (X11):** CSD corners and shadow; `safeStorage` backend is not `basic_text`, or the UI warns.
10. **Security:**
    - `window.api` exposes nothing generic.
    - `window.open('https://x')` opens the system browser and no new window appears.
    - Navigation to a foreign URL is blocked.
    - CSP header present in production (check with DevTools).
    - `ELECTRON_RUN_AS_NODE=1 ai-ide.exe` does nothing (fuse).

---

## 13. Sources

Electron docs and source (44-x-y):
- BaseWindow options: https://www.electronjs.org/docs/latest/api/structures/base-window-options and https://github.com/electron/electron/blob/44-x-y/docs/api/structures/base-window-options.md
- BrowserWindow API (setBackgroundMaterial, setVibrancy, setAccentColor, isSnapped, events): https://www.electronjs.org/docs/latest/api/browser-window
- Custom window styles (frameless, transparent, limitations): https://www.electronjs.org/docs/latest/tutorial/custom-window-styles
- Custom title bar: https://www.electronjs.org/docs/latest/tutorial/custom-title-bar
- Custom window interactions (drag regions, click-through): https://www.electronjs.org/docs/latest/tutorial/custom-window-interactions
- Window state persistence: https://www.electronjs.org/docs/latest/tutorial/window-state-persistence and https://www.electronjs.org/docs/latest/api/structures/window-state-persistence
- Electron 44 blog: https://www.electronjs.org/blog/electron-44-0
- Release notes: https://releases.electronjs.org/release/v44.0.0 , https://releases.electronjs.org/release/v44.6.0 , https://releases.electronjs.org/release/v44.7.0 , https://releases.electronjs.org/pr/53566
- Source: https://github.com/electron/electron/blob/44-x-y/shell/browser/native_window_views.cc , https://github.com/electron/electron/blob/44-x-y/shell/browser/native_window_views_win.cc , https://github.com/electron/electron/blob/44-x-y/shell/browser/native_window.cc , https://github.com/electron/electron/blob/44-x-y/shell/browser/api/electron_api_browser_window.cc , https://github.com/electron/electron/blob/44-x-y/shell/browser/ui/win/electron_desktop_window_tree_host_win.cc , https://github.com/electron/electron/blob/44-x-y/shell/browser/native_window_mac.mm
- Protocol (registerSource, handle): https://github.com/electron/electron/blob/44-x-y/docs/api/protocol.md and https://www.electronjs.org/docs/latest/api/protocol
- Security checklist: https://www.electronjs.org/docs/latest/tutorial/security
- Context isolation: https://www.electronjs.org/docs/latest/tutorial/context-isolation
- Sandbox: https://github.com/electron/electron/blob/44-x-y/docs/tutorial/sandbox.md
- safeStorage: https://www.electronjs.org/docs/latest/api/safe-storage
- nativeTheme (prefersReducedTransparency, inForcedColorsMode): https://github.com/electron/electron/blob/44-x-y/docs/api/native-theme.md
- webUtils.getPathForFile: https://github.com/electron/electron/blob/44-x-y/docs/api/web-utils.md
- Fuses: https://www.electronjs.org/docs/latest/tutorial/fuses

Electron GitHub issues and PRs:
- #38454 https://github.com/electron/electron/issues/38454 ; #38466 https://github.com/electron/electron/issues/38466 ; #38532 / PR #39708 https://github.com/electron/electron/pull/39708
- #39959 https://github.com/electron/electron/issues/39959 ; #40515 https://github.com/electron/electron/issues/40515 ; #41824 https://github.com/electron/electron/issues/41824
- #46753 https://github.com/electron/electron/issues/46753 ; PR #47386 https://github.com/electron/electron/pull/47386
- #47510 https://github.com/electron/electron/issues/47510 ; #48031 https://github.com/electron/electron/issues/48031 ; #48440 https://github.com/electron/electron/issues/48440
- #48554 https://github.com/electron/electron/issues/48554 ; PR #49428 https://github.com/electron/electron/pull/49428 ; PR #50706 https://github.com/electron/electron/pull/50706 ; PR #51218 https://github.com/electron/electron/pull/51218 ; PR #51252 https://github.com/electron/electron/pull/51252
- PR #39895 (opaque window DWM perf) https://github.com/electron/electron/pull/39895 ; PR #28207 (no system maximize for transparent) https://github.com/electron/electron/pull/28207
- Third-party report, layered window plus backgroundMaterial: https://github.com/NousResearch/hermes-agent/issues/94319

Microsoft:
- DWM_SYSTEMBACKDROP_TYPE: https://learn.microsoft.com/en-us/windows/win32/api/dwmapi/ne-dwmapi-dwm_systembackdrop_type
- Materials overview (fallbacks): https://learn.microsoft.com/en-us/windows/apps/develop/ui/materials
- Apply rounded corners in desktop apps: https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/ui/apply-rounded-corners
- Windows 11 geometry (8 px / 4 px radii): https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/geometry

Tooling:
- electron-vite guide, config, migration, dependency handling, isolated build: https://electron-vite.org/guide/ , https://electron-vite.org/config/ , https://electron-vite.org/guide/migration , https://electron-vite.org/guide/dependency-handling , https://electron-vite.org/guide/isolated-build , https://electron-vite.org/guide/dev
- electron-vite React-TS template: https://github.com/alex8088/quick-start/tree/master/packages/create-electron/playground/react-ts
- Vite dev HTML hook order (verified in vite@7.3.7 `dist/node/chunks/config.js`, `createDevHtmlTransformFn`); @vitejs/plugin-react@5.2.0 preamble injection (`dist/index.js`)
- electron-builder fuses: https://www.electron.build/v26/docs/tutorials/adding-electron-fuses ; Windows config: https://www.electron.build/v26/docs/win ; Windows signing: https://www.electron.build/docs/features/code-signing/code-signing-win
- macOS Liquid Glass wrapper (private API, optional): https://docsearch.algolia.com/mcp/docs/repo/meridius-labs/electron-liquid-glass ; Obsidian report on runtime vibrancy without creation-time translucency: https://forum.obsidian.md/t/translucent-window-shows-no-vibrancy-blur-on-macos-26-works-in-other-apps-fails-in-themes-default/115493
