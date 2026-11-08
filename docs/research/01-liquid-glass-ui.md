# 01 — Liquid Glass UI for the AI IDE (Electron/Chromium, 2025–2026)

Research date: 2026-10-11 · Target: Electron 44.7.0 (Chromium 152) · React 19.3 · TypeScript 5.9
Scope: the visual material system (glass), color, radii, the "racing edge glow", the transparent glass mode, and motion.
Window plumbing (frameless window, Mica/Acrylic/vibrancy, title bar) belongs to the Electron window research. This document only covers the parts the material system depends on.

> **How claims are marked.** **[V]** means we checked it ourselves on 2026-10-11 in Chromium **152.0.7977.130** (the Claude desktop app's built-in browser, which is the same Chromium 152 line as Electron 44.0's 152.0.7977.54). **[S]** means it comes from a cited source. **[R]** is our own recommendation or inference. Sources are listed at the end.

---

## 0. TL;DR — decisions for the build

1. **Glass goes on the chrome, never on the content.** Use glass for the sidebar, floating composer, popovers, menus, toasts and the scratchpad panel. Transcript messages, code blocks and diff views sit on near-solid surfaces. Apple says the same thing ("Don't use Liquid Glass in the content layer" [S: HIG Materials]). NN/g and Infinum both show that legibility falls apart when glass spreads everywhere [S].
2. **Three surface levels** (§7). L1 is the sidebar: large, cheap blur, no refraction. L2 covers panels and sheets: more opaque. L3 is the composer, popovers and menus: smallest and most "liquid", with the SVG lens refraction, a specular rim and a deep shadow.
3. **Real refraction is viable because we only target Chromium.** `backdrop-filter: url(#svgFilter)` **works in Chromium 152 [V]**. Safari (WebKit bug 245510, still open, PRs in review in Jul–Sep 2026) and Firefox (bug 1961378 → 1995195, open) still don't support it [S]. Because Electron is always Chromium, we ship it. Keep a plain `blur() saturate()` fallback for perf mode and during resizes.
4. **Use a generated lens map, not `feTurbulence`, for the "Liquid Glass" look.** Generate a per-size displacement map, rim-only, using a convex-squircle profile and Snell's law (the kube.io approach). Feed it in with `<feImage>` and apply it with `<feDisplacementMap>`. Tested defaults that look right: `bezel ≈ min(26px, h/4)`, `thickness 1.4`, `ior 1.5`, and **pre-blur ≥ 1.5–2px** to hide aliasing [V]. Map generation takes about 12–20 ms per size [V], so regenerate only after a resize settles.
5. **CSS cannot blur the desktop.** `backdrop-filter` only sees the page's own pixels [S: Electron docs]. The user's "whole app transparent and blurry" mode therefore needs **native window materials**: `setBackgroundMaterial('acrylic')` on Windows 11 22H2+, `setVibrancy()` on macOS, nothing on Linux. Add a **dimming scrim of at least 45%** on top for legibility (Apple's minimum for clear glass is 35%, and our computed contrast table in §6.3 shows text-heavy UIs need more).
6. **Edge glow = an SVG `<rect rx>` with `pathLength="1000"` and an animated `stroke-dashoffset`.** This gives constant speed around the perimeter and exactly follows the corner radius. It works in Chromium 152 [V]. A rotating `conic-gradient` is the wrong tool here: it sweeps at a constant *angle*, so the light speeds up and slows down along a wide rectangle.
7. **Palette is OKLCH-defined: violet / iris / magenta / pink / blue / sky / cyan / teal** on a deep blue-violet ink. **No orange, amber, beige or terracotta anywhere.** Warnings use pink plus an icon, not amber. Tokens and contrast checks are in §6.
8. **Motion uses Apple-style springs** (duration + bounce). CSS gets precomputed `linear()` curves (§11) and JS uses `motion` (pin `13.4.x`, §11.4). Use `<MotionConfig reducedMotion="user">` and also honour `prefers-reduced-transparency`, `prefers-contrast` and `forced-colors`.
9. **The 60 fps rules that matter**: at most ~6 visible `backdrop-filter` surfaces; never animate `opacity` on a *wrapper* of glass (it creates a backdrop root and the blur pops); never put `will-change: opacity|filter` on glass ancestors; never nest glass in glass (the composer is a *sibling* layer over the main island, and popovers live in the top layer); animate only `transform` and `opacity`; pause ambient motion and the glow when the window is unfocused, hidden or on battery.

---

## 1. What Apple's Liquid Glass actually is (and what to copy)

Apple introduced Liquid Glass at WWDC25 (June 9, 2025) for iOS/iPadOS/macOS/tvOS/visionOS/watchOS 26 [S: Wikipedia, WWDC25 #219]. In Apple's words, the material "dynamically bends, shapes, and concentrates light in real time" instead of scattering it the way earlier blur materials did [S: WWDC25 #219].

| Property (Apple) | What Apple says [S] | Web/Electron translation [R] |
|---|---|---|
| **Lensing** | Bends and concentrates light; gives "definition against the background" | `feDisplacementMap` driven by a rim-only lens map (§8) |
| **Specular highlights** | Light sources "shine on the material producing highlights that respond to geometry"; light moves around the silhouette on interaction | 1px top inner highlight, a gradient rim (mask-composite ring) and an optional pointer-following highlight (§7.4) |
| **Adaptivity** | Small elements flip light↔dark based on what's behind. Bigger ones (menus, sidebars) adapt but don't flip | We control the backdrop (aurora), so we skip flipping. In glass mode, use a fixed dark scrim plus text-shadow |
| **Two variants** | *Regular* is adaptive and works anywhere. *Clear* is permanently more transparent, for media-rich backgrounds only, and needs a **dimming layer**. "Should never be mixed." | Liquid (colorful) mode ≈ Regular. The user's Glass mode ≈ Clear + dimming scrim |
| **Dimming** | Over bright content, add "a dark dimming layer of 35% opacity" [S: HIG] | Our scrim is ≥45% by default because an IDE is text-dense (§6.3) |
| **Tint** | "Only used to bring emphasis to primary elements… Avoid tinting all your elements" | Accent-tinted glass only for the send button, the active chat row and the primary CTA |
| **Shadows** | Shadow opacity goes up over text and down over light solid backgrounds. Larger glass casts deeper shadows | Composer shadow goes up when transcript text scrolls under it (`[data-over-content]`) |
| **Materialize** | "Instead of fading, Liquid Glass objects materialize in and out by gradually modulating the light bending and lensing" | Popover entry: scale 0.94→1 + opacity + backdrop blur ramp, with lens `scale` ramped 0→N (§11) |
| **Morphing** | Controls morph between contexts; menus "pop open" from the tap point | Shared-element morph (Motion `layoutId`), `transform-origin` at the anchor |
| **Scroll edge effect** | Content dissolves into the background under bars | `mask-image` fade on the transcript scroller above the composer (§7.6) |
| **Accessibility** | Reduce Transparency → frostier. Increase Contrast → mostly black/white plus contrasting border. Reduce Motion → less intense effects, no elasticity | `prefers-reduced-transparency`, `prefers-contrast: more`, `prefers-reduced-motion` (§12) |
| **Usage rule** | "Use Liquid Glass effects sparingly… Limit these effects to the most important functional elements" [S: HIG] | Hence the 3 levels, with only L3 refracting |

**Criticism to design against [S]:**
- NN/g (Oct 10, 2025, "Liquid Glass Is Cracked"): text over busy backgrounds is illegible; "Motion for motion's sake is not usability"; controls that appear and disappear hurt learnability; hit targets get cramped.
- Infinum measured contrast as low as **1.5:1** in iOS 26 betas, against a 4.5:1 requirement.
- Apple added a "Tinted" (toned-down) option in iOS 26.1.

**Our guardrails:** text on glass must meet ≥4.5:1 against the *worst-case* backdrop (§6.3). Controls stay put (no context-hiding). Motion has to communicate a state change.

---

## 2. Web technique catalogue

| Technique | Gives | Cost | Chromium 152 | Use for |
|---|---|---|---|---|
| `backdrop-filter: blur() saturate() brightness()` | Frosted glass | GPU, scales with blurred **area** and how often the backdrop changes | Yes [V] | All 3 levels |
| `backdrop-filter: url(#f)` + `feTurbulence`→`feDisplacementMap` | "Wavy/rippled" refraction everywhere, size-independent | Medium | **Yes [V]** | Optional "liquid ripple" on decorative surfaces; *not* the Apple look |
| `backdrop-filter: url(#lens)` + `feImage` (generated map)→`feDisplacementMap` | **Apple-style rim lensing**: flat interior, bent edges | Map gen ~12–20 ms once per size [V]; per-frame cost similar to one more filter pass | **Yes [V]** | L3 only (composer, popovers, toggles) |
| Chromatic aberration (3× displacement per channel) | Prism fringe at rim | ~3× lens cost | Should work (not tested) | Off by default; "Prominent" setting |
| CSS specular (inset shadows, mask-composite gradient ring, pointer radial) | Rim light, thickness | Cheap (paint once; pointer highlight repaints a small layer) | Yes | All glass |
| Extended backdrop + `mask-image` (Josh Comeau) | Blur that "sees" content just outside the element; thick-glass edge | One more blur layer | Yes [S] | Optional for the composer's top edge |
| WebGL shader refraction | True physically-based lens, can sample outside bounds | Needs a canvas copy of the DOM; heavy | n/a | **No.** HTML-in-Canvas (`drawElementImage`, `content="drawable"`) is still an origin trial in Chrome 148–155 [S] |
| SVG goo (blur + alpha-threshold `feColorMatrix`) | Metaball merge ("droplets join") | `filter` on a container, so paint plus filter every frame while animating | Yes | Brief merges only (attachment chips → composer) |

### 2.1 Why `feTurbulence` isn't "Liquid Glass"
Noise-driven displacement warps the whole surface uniformly. It's a valid "liquid" effect (verified visible in Chromium 152 [V]), but Apple's material keeps the **interior undistorted** and bends light only along the **rim**, the way a thick convex lens does. You need a displacement map whose vectors are zero in the interior and point *inward* along the rim. kube.io derives this from a surface height profile and Snell's law [S]. Aave independently arrived at the same "displacement map is the portable primitive" conclusion [S].

### 2.2 Rules for `feDisplacementMap` in this use [S kube.io + V]
- `color-interpolation-filters="sRGB"` on the `<filter>`. Without it the map is converted to linearRGB and the vectors get skewed.
- Encoding: `R = 128 + x·127`, `G = 128 + y·127`, B ignored, A = 255. `xChannelSelector="R" yChannelSelector="G"`.
- The displacement is `P'(x,y) = P(x + scale·(R/255 − 0.5), y + scale·(G/255 − 0.5))`, so the **max shift is `scale/2`**. If you normalise vectors to the max shift `S`, set `scale = 2·S` [R, verified visually].
- Convex profiles point the vectors **inward** (sample toward the centre), so no ray samples outside the element. This matters because a backdrop filter can't see past the element's bounds [S kube.io, LogRocket].
- The filter's user space origin is the element's border-box top-left. `filterUnits="userSpaceOnUse" x=0 y=0 width=W height=H` and `<feImage x=0 y=0 width=W height=H>` lined up correctly on elements at arbitrary page positions [V].
- The map must match the element size. `feImage` does not follow the element as it resizes [S kube.io], so regenerate on resize (debounced) and fall back to a plain blur while resizing (§8).
- Without supersampling, steep rims alias ("staircase" stripes at the bottom edge). A pre-blur of 1.5–2px before the displacement fixes this [V].

---

## 3. Chromium / Electron specifics

### 3.1 Support matrix (verified 2026-10-11)
| Feature | Chromium 152 (Electron 44) | Notes |
|---|---|---|
| `backdrop-filter: blur()/saturate()/brightness()` | ✅ [V] | Baseline 2024 [S MDN] |
| `backdrop-filter: url(#svg)` incl. `feImage` data-URL + `feDisplacementMap` | ✅ [V] | Safari ❌ (WebKit 245510 open; Jul–Sep 2026 PRs 68613/68614/69566 under review; trunk was crashing the GPU process on the testcase as of 2026-09-05). Firefox ❌ (1961378 dup → 1995195 open) [S] |
| `CSS.supports('backdrop-filter','url(#x) blur(2px)')` | `true` [V] | Useless for detection elsewhere: Safari also parses it and then renders nothing [S] |
| `corner-shape: squircle` / `superellipse()` | ✅ [V] (shipped Chrome 139 [S]) | Box-shadow ring followed the squircle [V]. **Don't** use it on lens surfaces (the lens map assumes circular arcs) |
| `linear()` easing, `@property`, `mask-composite: exclude` | ✅ [V] | |
| `prefers-reduced-transparency` | ✅ [V] (Chrome 118+ [S]) | Windows maps it to Settings › Personalization › Colors › *Transparency effects* [S MDN] |
| Anchor positioning (`anchor-name`, `position-area`), `@starting-style`, `interpolate-size`, `field-sizing: content` | ✅ [V] | Good for popovers and the auto-growing composer |
| `offset-path: inset(… round …)` | ✅ [V] | Alternative glow implementation (§9.4) |
| View Transitions (`document.startViewTransition`, React 19.3 `<ViewTransition>`) | ✅ [V] | React 19.3 (2026-09-09) made `<ViewTransition>` stable [S]. Chrome keeps backdrop-filter during VTs, WebKit doesn't [S WebKit 302256] |
| `oklch()`, `color-mix()`, relative color | ✅ [V] | Use OKLCH for all tokens |

### 3.2 Backdrop root: the #1 "my blur disappeared" bug [S MDN]
A `backdrop-filter` only sees content up to its nearest **backdrop root**. These ancestors create one:
- `filter`
- `opacity < 1`
- `mask` / `mask-image` / `mask-border` / `clip-path`
- `backdrop-filter`
- `mix-blend-mode ≠ normal`
- **`will-change` naming any of those**

Consequences for us [R]:
- **Never fade a wrapper** that contains glass (for example an `AnimatePresence` parent animating `opacity`). The child's blur goes blank for the whole fade and then pops in. Animate `opacity` and `transform` **on the glass element itself**.
- No `will-change: opacity` or `will-change: filter` on layout containers. `will-change: transform` is fine (it isn't in the list).
- Glass inside glass only blurs the parent's pixels, because an element with `backdrop-filter` is itself a backdrop root. Two cases matter here. A menu rendered *inside* the composer would only see the composer. And **the composer must not be a DOM descendant of the main glass island**, or its lens would only bend the transcript and the island's tint, never the aurora. **Render the composer dock as a sibling layer over `.main`** (§7.6), and **render popovers and menus in the top layer** (`popover` attribute or a portal to `<body>`) so they blur the real page.
- The transcript scroller's `mask-image` fade (§7.6) turns it into a backdrop root for its descendants. That's one more reason messages must not contain glass.
- Chromium recently fixed a case where "even the presence of an effect node for a 2D transform scale breaks backdrop filter descendants" (crbug 415354762) [S]. If a glass element inside a scaled container goes blank, check this first.

### 3.3 Other gotchas
- **`overflow: hidden` clips before filters** in Chrome, so blur loses neighbouring pixels. `mask-image` clips after filters [S Comeau]. Don't wrap the extended-backdrop trick in `overflow: hidden`.
- **SVG `<filter>` hosts:** render the defining `<svg>` as `width="0" height="0" style="position:absolute"` with `aria-hidden`. Avoid `display:none` (it works in Chromium, but it's a known cross-engine trap) [R].
- **Unique, CSS-safe filter ids.** Don't put React `useId()` output straight into `url(#…)` (it contains characters that need escaping). Use a counter (`lg-lens-12`) [R].
- **CSP:** `feImage` with a data-URL map is an image load. The Electron CSP needs `img-src 'self' data:` (plus `blob:` if you switch to `OffscreenCanvas.convertToBlob`) [R].
- **Measure layout size, not visual size:** use `offsetWidth/offsetHeight`, not `getBoundingClientRect()`, when building lens maps. The latter includes transforms, so a popover mid-spring would generate a wrong-size map [R].
- **DPR:** lens maps were verified at DPR 1 [V]. On Windows 125%/150% scaling, Chromium scales filter user units with the element. Re-check visually at 150% and regenerate maps on `matchMedia('(resolution: …)')` change [R].
- **CSS `backdrop-filter` in a transparent window cannot blur the desktop**: "The CSS `blur()` filter only affects the window's own web contents" [S Electron docs]. That is why Glass mode needs native materials (§10).
- **Transparent windows on Windows**: about 5% of Windows users get a black or grey background instead of transparency (electron#40515, open from Electron 25 up to at least 39.2.6, no official fix). Workarounds include disabling hardware acceleration, `opacity: 0.9999999`, recreating the window on DWM/GPU loss, and disabling fullscreen optimizations [S]. Documented limitations also include no click-through, "not resizable" (with `resizable: true` it may break on some platforms), not transparent while DevTools is open, and no maximize via title-bar double-click on Windows [S Electron docs]. **Keep the default (Liquid) mode on a non-`transparent` window.**
- Warp reports the same class of issues on Windows: transparency fails with DX12 and with NVIDIA "Vulkan/OpenGL present method = Auto/Prefer layered"; Linux has no blur [S Warp docs]. Expect the same support matrix.

---

## 4. Performance: how to keep 60 fps (and 120/165 Hz)

### 4.1 Cost model
- A blur reads neighbouring pixels for every output pixel, so **cost grows with the blurred area** and with the radius [S]. The bigger lever is **how often the backdrop changes**. Chromium reuses a backdrop-filtered layer's texture when there's no damage under or in it, with "zero GPU work for that subtree" [S, third-party Chromium notes]. Static backdrop means cheap. Scrolling content or animated aurora under glass means re-blur every frame.
- Chromium's damage tracker deliberately **expands damage under backdrop-filter surfaces** (from `cc/trees/damage_tracker.cc`: "contributing surfaces with backdrop filters can expand the damage caused by contributors underneath them") [S]. One small change under a big blurred panel can force the whole panel to recompute.
- Animated *filter values* (blur radius, `scale` on `feDisplacementMap`) are cheap to change per kube.io. Changing **shape or size** forces a map rebuild [S].
- Microsoft: acrylic is "GPU-intensive, which can increase device power consumption and shorten battery life", and it's auto-disabled on Battery Saver, low-end hardware and with transparency turned off [S]. Copy that policy.

### 4.2 Probe on the dev machine [V, indicative only]
In Chromium 152 on this Windows 11 machine (165 Hz display, DPR 1, 643×1273 viewport) we ran 4 small glass cards (one with a `feTurbulence` url filter, two with lens maps), 3 large `blur(24px) saturate(170%)` panels covering most of the viewport, an animated full-window gradient layer underneath (transform-only), and the SVG edge glow with a `filter: blur(4px)` halo. That combination held **~164 fps, p95 frame 6.2 ms** across every configuration. This shows the recipe isn't pathological. It says **nothing about low-end iGPUs at 2560×1600**, so the budget below stays conservative.

### 4.3 Budget and rules [R]
1. **≤ 6 simultaneously visible backdrop-filter surfaces.** Typical screen: sidebar, main island, composer, plus 0–2 popovers or toasts. Scratchpad open = +1.
2. **Refraction (`url(#lens)`) only on L3**, and at most 2 at once (composer + one open popover).
3. **Don't stack glass on glass edge-to-edge.** Microsoft warns about seams and optical illusions with adjacent or layered acrylic [S]. Leave an 8px gutter of aurora between islands.
4. **Animate only `transform` and `opacity`.** Never animate `width`, `height`, `top`, `border-radius` or `box-shadow` on glass. For size changes, use Motion `layout` (FLIP transforms) or snap instantly.
5. **The background behind glass should be static most of the time.** The ambient aurora drift is slow (≥40 s cycles), transform-only on pre-blurred radial gradients (no `filter: blur()` on the blobs), and **paused** when the window is blurred or hidden, on battery, under reduced motion, or when "Performance mode" is on.
6. **Hide streaming text from the composer's backdrop.** Fade the transcript out above the composer (scroll-edge mask, §7.6). Then the composer's backdrop is mostly static aurora while tokens stream in.
7. `will-change: transform` only during an animation (Motion handles this). Never apply `will-change` globally to glass.
8. **Use `contain: layout paint` on islands** (not `contain: strict` on glass hosts, which affects sizing). It keeps paint invalidation local [R].
9. **A Performance mode setting** switches all `url(#lens)` to plain blur, sets **L1/L2 blur to 0**, drops L3 to 6px, and turns off the glow halo blur and the ambient drift. In Liquid mode the aurora is made of already-soft radial gradients, so blurring it changes almost nothing visually. L1/L2 without `backdrop-filter` (tint only) look nearly identical and cost nothing. Blur only earns its cost where *detailed* content (text, UI) passes behind glass: the composer, popovers and toasts. Auto-enable it on `powerMonitor.onBatteryPower` (main process), on `prefers-reduced-transparency` (switches to *solid* instead), or if idle-frame p95 exceeds 1.5× the frame budget for 3 s after startup.
10. **How to measure:** DevTools › Rendering › *Frame Rendering Stats*, *Paint flashing*, *Layer borders*; Performance panel (GPU track); `chrome://gpu` in a debug BrowserWindow to confirm hardware acceleration. Test on an Intel/AMD iGPU laptop at 150% scaling.

---

## 5. How premium apps style this (survey)

| App | What's documented | Takeaway for us |
|---|---|---|
| **Apple macOS Tahoe** | Windows with toolbars get a **larger corner radius, concentric with the glass toolbar elements**. Titlebar-only windows stay smaller. Critics: big radii cost density and crowd corner content [S Sublime forum, mjtsai] | Keep the *window* radius modest. Use bigger radii on floating items. Apply concentricity to nested items only |
| **Linear** (refresh, Mar 12 2026) | Sidebar "a few notches dimmer" so content leads. Smaller icons, muted inactive items, more vertical padding. Fewer, softer separators. Compact rounded tabs. Density kept. Theme tool exposes hue/chroma/lightness per token. Earlier 2024 redesign moved theme generation **HSL → LCH** [S] | Sidebar glass dimmer than the main island. Separators via tint, not lines. OKLCH tokens + generator |
| **Raycast** ("The New Raycast", public beta May 14 2026) | Rebuilt from scratch for Tahoe. "Liquid Glass is used in tasteful ways to enhance the functional nature of a launcher" [S] | Glass for function, not decoration |
| **Arc** | Sidebar-first, translucent, gradient from a user-chosen **theme color**. Pills tinted with the theme color at low alpha. Rare borders, tinted washes separate panes. Content sits in an inset rounded card [S, third-party analysis] | Our layout model: colorful window backdrop + glass sidebar + inset content island. Offer a theme-hue picker restricted to the purple→cyan arc |
| **Warp** | Opacity slider 1–100. Windows "backdrop": none / mica / acrylic / mica_alt. Blur radius on macOS. **No blur on Linux**. Themes support **gradient backgrounds/accents** and background images [S] | Same per-OS matrix for Glass mode. Expose opacity/dim slider. Document GPU caveats |
| **Zed** | GPU-rendered, dense. Default `buffer_font_size` **15**, `.ZedMono` (Lilex) [S] | Code 13–15px. Dense chrome |
| **Cursor 2.0** | Agent-centred layout with an agents sidebar. Strong user pushback when the primary sidebar moved right; the option to move it left shipped [S forum] | Chats stay on the **left** (also the user's requirement) |
| **Vercel Geist (v0)** | "Materials" elevation scale: base/small 6px, medium/large 12px, tooltip 6px, menu 12px, modal 12px, fullscreen 16px. Radius grows with elevation [S] | Our radius scale also grows with elevation (§6.4) |
| **Claude Code desktop** (redesign Apr 14 2026) | One sidebar of sessions filterable by status/project/environment and groupable by project. Every pane draggable into a grid (terminal, editor, diff, preview). Side chats [S] | Group chats by workspace folder. Make the scratchpad a dockable pane |
| **ChatGPT composer** | One **+** menu groups attach/tools/modes. Removable mode chips show scope before sending. **Critique: hiding "attach" in + fights the paperclip habit** [S AIUX teardown]. Model picker lives in the chat bar [S OpenAI release notes] | The user's dedicated **folder** and **file** buttons next to the composer are the right call. Chips for attached folders/files go *inside* the composer, removable |
| Perplexity, ChatGPT desktop chrome, Claude desktop chat UI | No primary design documentation found | Not guessed |

**Synthesised density baseline [R]:**

| Element | Size |
|---|---|
| Sidebar | 264px (resizable 220–360) |
| Sidebar row height | 30px |
| UI text | 13px/1.35 |
| Transcript | 15px/1.6, column `max-width: 46rem` (~70ch) |
| Composer | same max width as transcript; min height 56px; auto-grow to 40vh |
| Folder/file buttons | 40px circular glass "droplets" left of the composer |
| Code | 13px mono |

---

## 6. Design direction: colorful without looking generic

### 6.1 Brief
- **Three words: "luminous, fluid, precise."**
- Dark-first IDE with a light theme as secondary.
- The signature is a **multi-hue aurora** (violet → magenta → blue → cyan) seen *through* glass. It is not a two-stop indigo→violet button gradient; that's the generic AI-app tell we avoid [S anti-slop guidance, R].
- Color lives in the backdrop, the glow and the accents. Surfaces stay neutral ink so text stays readable.
- **No orange, amber, beige, terracotta or cream** (user brief). Warning states use **pink + icon**, errors use **rose** (hue 5–10).

### 6.2 Palette tokens (OKLCH, gamut-checked; hex = sRGB)

| Token | OKLCH | Hex | Role |
|---|---|---|---|
| `--ink-0` | `oklch(0.13 0.035 285)` | #060514 | Window base (behind aurora) |
| `--ink-1` | `oklch(0.17 0.04 285)` | #0e0c20 | Solid surfaces, tint base |
| `--ink-2` | `oklch(0.21 0.05 288)` | #18142e | Raised solid (code blocks) |
| `--violet` | `oklch(0.60 0.25 298)` | #9749ff | Aurora / glow |
| `--iris` | `oklch(0.74 0.15 295)` | #b296ff | **Accent** on dark (links, icons, focus) |
| `--iris-strong` | `oklch(0.56 0.26 293)` | #8335ff | Filled primary button (white text 5.4:1) |
| `--magenta` | `oklch(0.66 0.27 340)` | #f325c4 | Aurora / glow |
| `--pink` | `oklch(0.76 0.17 350)` | #ff7fc0 | Secondary accent, **warning** |
| `--blue` | `oklch(0.62 0.20 262)` | #3c7dff | Aurora, info |
| `--sky` | `oklch(0.72 0.16 240)` | #11afff | Aurora |
| `--cyan` | `oklch(0.80 0.14 215)` | #04d4f6 | Aurora / glow, "AI working" |
| `--teal` | `oklch(0.78 0.13 185)` | #05d3c3 | Aurora |
| `--success` | `oklch(0.80 0.15 165)` | #41dca5 | Success |
| `--danger` | `oklch(0.70 0.19 5)` | #fa618e | Error (rose) |
| `--text-1` | `oklch(0.97 0.01 290)` | #f5f4fc | Primary text |
| `--text-2` | `oklch(0.82 0.03 290)` | #c3c1d7 | Secondary text |
| `--text-3` | `oklch(0.76 0.035 290)` | #b0aec6 | Tertiary/meta (≥4.5:1 even on worst-case glass) |
| Light: `--l-base` / `--l-text-1` / `--l-text-2` / `--l-accent` | `oklch(0.975 0.012 300)` / `(0.22 0.04 290)` / `(0.42 0.04 290)` / `(0.52 0.22 293)` | #f8f5fe / #1a172c / #4c4a62 / #743ed8 | Light theme |

Chroma was clamped to sRGB (e.g. `--iris` max chroma at L 0.74/h 295 is 0.150). Unclamped values get gamut-mapped differently on P3 vs sRGB displays, so keep them clamped for predictability [V computed].

### 6.3 Contrast, computed (WCAG 2.x, sRGB compositing) [V computed]

| Pair | Ratio |
|---|---|
| text-1 / text-2 / text-3 on `--ink-1` | 17.6 / 10.9 / 8.9 |
| `--iris` / `--pink` / `--cyan` / `--danger` on `--ink-1` | 7.8 / 8.3 / 10.8 / 6.6 |
| White on `--iris-strong` | 5.4 |
| Light theme: text-1 / text-2 / accent on `--l-base` | 16.2 / 7.9 / 5.7 |

**Glass over a worst case.** In Liquid mode the backdrop is our aurora: a blob at 60% opacity over ink. With dark tint α = 0.5 that gives text-1 ≥ 9.1, text-2 ≥ 5.6 and text-3 ≥ 4.6, so **tint α ≥ 0.5 on L2/L3 is safe**. Over *pure white* content (Glass mode with a white window behind, no OS darkening):

| Dark tint/scrim α over white | text-1 | text-2 |
|---|---|---|
| 0.45 | 2.8 ❌ | 1.8 ❌ |
| 0.55 | 3.9 ❌ | 2.4 ❌ |
| 0.60 | 4.7 ✅ | 2.9 ❌ |
| 0.72 | 7.2 ✅ | 4.5 ✅ |

So Glass mode **must** rely on the OS material's own darkening (Windows dark acrylic, macOS dark vibrancy) **plus** our scrim (default 0.45), text-shadow, and a "Increase contrast" toggle that forces α ≥ 0.72. On Linux (no OS material) the default scrim is 0.62.

### 6.4 Radii, spacing, type [R]
- **Window**:
  - Windows 11 rounds top-level windows at **8px**, and **not when maximized or snapped**, or in VMs/AVD [S Microsoft].
  - macOS Tahoe varies the radius by window type [S], so read it from a platform token and let the user override it.
  - `--r-window: 8px` (win32), `12px` (darwin default), `0` when maximized or fullscreen.
- **Scale** (grows with elevation, like Geist/Fluent): `--r-control: 10px` · `--r-row: 10px` · `--r-popover: 16px` · `--r-island: 18px` · `--r-composer: 24px` · `--r-pill: 999px`.
- **Concentric inner radius** = outer − padding. For example, the send button inside the composer: `calc(var(--r-composer) - 8px)` = 16px.
- **`corner-shape: squircle`** on islands, popovers and buttons (Chromium-only polish, already in Electron 44). Not on lens surfaces.
- **Spacing**: 4px grid. Island gutter 8px. Composer padding 8px.
- **Type** (deliberate, not defaults):
  - UI/body: **Manrope Variable** (OFL). Geometric, slightly rounded, matches liquid shapes.
  - Display (empty-state greeting, settings headers only): **Fraunces Variable** with the SOFT axis up.
  - Code/scratchpad: **JetBrains Mono** (OFL).
  - Bundle locally (offline app, strict CSP). Pin versions when scaffolding.

---

## 7. The glass recipe: production CSS

File: `src/renderer/styles/tokens.css` and `glass.css`. Mode switches are attributes on `<html>`:
- `data-theme="dark|light"`
- `data-material="liquid|glass|solid"`
- `data-fx="full|lite"` (Performance mode)
- `data-glow="on|off"`
- `data-motion="full|reduced"`
- `data-window-focused="true|false"`
- `data-platform="win32|darwin|linux"`
- `data-maximized`

JS computes the *effective* values from user settings plus media queries plus the main-process signals. CSS only reads attributes, so there is a single source of truth.

### 7.1 Tokens
```css
@layer tokens, base, glass, components, utilities;

@layer tokens {
  :root {
    color-scheme: dark;
    /* palette (see §6.2) — purples, pinks, blues, cyans. No orange/amber/beige. */
    --ink-0: oklch(0.13 0.035 285);
    --ink-1: oklch(0.17 0.04 285);
    --ink-2: oklch(0.21 0.05 288);
    --violet: oklch(0.60 0.25 298);
    --iris: oklch(0.74 0.15 295);
    --iris-strong: oklch(0.56 0.26 293);
    --magenta: oklch(0.66 0.27 340);
    --pink: oklch(0.76 0.17 350);
    --blue: oklch(0.62 0.20 262);
    --sky: oklch(0.72 0.16 240);
    --cyan: oklch(0.80 0.14 215);
    --teal: oklch(0.78 0.13 185);
    --success: oklch(0.80 0.15 165);
    --danger: oklch(0.70 0.19 5);
    --warning: var(--pink);
    --text-1: oklch(0.97 0.01 290);
    --text-2: oklch(0.82 0.03 290);
    --text-3: oklch(0.76 0.035 290);
    --accent: var(--iris);
    --accent-fill: var(--iris-strong);
    --focus-ring: 0 0 0 2px var(--ink-1), 0 0 0 4px var(--iris);

    /* radii (grow with elevation) */
    --r-window: 8px;
    --r-control: 10px;
    --r-row: 10px;
    --r-popover: 16px;
    --r-island: 18px;
    --r-composer: 24px;
    --r-pill: 999px;
    --gutter: 8px;

    /* glass tints (dark ink, alpha per level) */
    --glass-tint-1: oklch(0.17 0.04 285 / 0.42);   /* sidebar   */
    --glass-tint-2: oklch(0.17 0.04 285 / 0.62);   /* panels    */
    --glass-tint-3: oklch(0.19 0.05 288 / 0.52);   /* composer/popovers */
    --glass-accent-tint: oklch(0.56 0.26 293 / 0.22); /* tinted glass: send btn, active row */

    /* rims / specular */
    --rim-top: oklch(1 0 0 / 0.28);
    --rim: oklch(1 0 0 / 0.09);
    --rim-light: linear-gradient(135deg,
      oklch(1 0 0 / 0.55) 0%, oklch(1 0 0 / 0.08) 32%,
      oklch(1 0 0 / 0) 55%, oklch(1 0 0 / 0.16) 100%);

    /* shadows: neutral + a violet ambient bounce; never pure black */
    --shadow-2: 0 1px 1px oklch(0.08 0.03 285 / 0.30), 0 10px 28px -10px oklch(0.08 0.03 285 / 0.55);
    --shadow-3: 0 1px 1px oklch(0.08 0.03 285 / 0.35), 0 12px 32px -10px oklch(0.08 0.03 285 / 0.60),
                0 28px 64px -24px oklch(0.45 0.22 295 / 0.45);

    /* backdrop-filter recipes per level */
    --blur-1: 28px; --sat-1: 160%;
    --blur-2: 24px; --sat-2: 170%;
    --blur-3: 10px; --sat-3: 190%; --bright-3: 1.06;

    --text-shadow-glass: none;
    --glass-dim: 0;                       /* scrim alpha, used in glass mode */
  }

  :root[data-platform="darwin"] { --r-window: 12px; }
  :root[data-maximized]          { --r-window: 0px; }
  :root[data-fx="lite"]          { --blur-1: 0px; --blur-2: 0px; --blur-3: 6px; }

  :root[data-theme="light"] {
    color-scheme: light;
    --ink-0: oklch(0.93 0.03 300);
    --ink-1: oklch(0.975 0.012 300);
    --ink-2: oklch(0.95 0.02 300);
    --text-1: oklch(0.22 0.04 290);
    --text-2: oklch(0.42 0.04 290);
    --text-3: oklch(0.50 0.04 290);
    --accent: oklch(0.52 0.22 293);
    --accent-fill: oklch(0.52 0.22 293);
    --glass-tint-1: oklch(0.99 0.008 300 / 0.50);
    --glass-tint-2: oklch(0.99 0.008 300 / 0.68);
    --glass-tint-3: oklch(0.99 0.008 300 / 0.60);
    --rim-top: oklch(1 0 0 / 0.85);
    --rim: oklch(0.30 0.05 290 / 0.10);
    --shadow-3: 0 1px 1px oklch(0.30 0.05 290 / 0.10), 0 12px 32px -10px oklch(0.30 0.08 290 / 0.25),
                0 28px 64px -24px oklch(0.55 0.22 295 / 0.25);
  }

  /* User's transparent "Glass" mode: no palette colors, neutral clear glass over the OS material */
  :root[data-material="glass"] {
    --accent: oklch(0.98 0 0);
    --accent-fill: oklch(1 0 0 / 0.22);
    --focus-ring: 0 0 0 2px oklch(0 0 0 / 0.5), 0 0 0 4px oklch(1 0 0 / 0.9);
    --glass-tint-1: transparent;           /* sidebar = OS material only (no layered acrylic) */
    --glass-tint-2: oklch(1 0 0 / 0.06);
    --glass-tint-3: oklch(1 0 0 / 0.10);
    --glass-accent-tint: oklch(1 0 0 / 0.16);
    --rim-top: oklch(1 0 0 / 0.50);
    --rim: oklch(1 0 0 / 0.16);
    --shadow-2: 0 8px 24px -10px oklch(0 0 0 / 0.35);
    --shadow-3: 0 12px 36px -12px oklch(0 0 0 / 0.45);
    --blur-1: 0px;                          /* desktop blur comes from acrylic/vibrancy */
    --text-shadow-glass: 0 1px 2px oklch(0 0 0 / 0.45);
    --glass-dim: 0.45;                      /* user slider 0.25–0.75; ≥0.72 with Increase contrast */
  }
  :root[data-material="glass"][data-platform="linux"] { --glass-dim: 0.62; }

  /* Reduced transparency / user "Solid" / forced by Performance+battery */
  :root[data-material="solid"] {
    --glass-tint-1: var(--ink-1);
    --glass-tint-2: var(--ink-1);
    --glass-tint-3: var(--ink-2);
    --blur-1: 0px; --blur-2: 0px; --blur-3: 0px;
    --sat-1: 100%; --sat-2: 100%; --sat-3: 100%; --bright-3: 1;
  }

  @media (prefers-contrast: more) {
    :root { --rim: oklch(1 0 0 / 0.35); --glass-tint-2: oklch(0.17 0.04 285 / 0.85);
            --glass-tint-3: oklch(0.17 0.04 285 / 0.80); --text-2: var(--text-1); }
    :root[data-material="glass"] { --glass-dim: 0.72; }
  }
}
```

### 7.2 App backdrop (the "colorful" layer)
```css
@layer base {
  html, body { height: 100%; margin: 0; background: transparent; color: var(--text-1); }

  .app-backdrop {                  /* first child of <body>, behind everything */
    position: fixed; inset: 0; z-index: -1; pointer-events: none;
    background: var(--ink-0);
    overflow: clip;
  }
  .app-backdrop > .blob {          /* 3–4 pre-blurred gradients; animate transform only */
    position: absolute; width: 70vmax; height: 70vmax; border-radius: 50%;
    will-change: transform;        /* layer promotion; NOT opacity/filter (backdrop-root trap) */
    animation: drift var(--drift-dur, 48s) var(--drift-ease, ease-in-out) infinite alternate;
  }
  .blob.b1 { left: -18vmax; top: -22vmax; background: radial-gradient(closest-side, oklch(0.60 0.25 298 / .60), transparent); }
  .blob.b2 { right: -20vmax; top: -10vmax; background: radial-gradient(closest-side, oklch(0.66 0.27 340 / .42), transparent); --drift-dur: 56s; }
  .blob.b3 { left: 20vw; bottom: -30vmax; background: radial-gradient(closest-side, oklch(0.80 0.14 215 / .34), transparent); --drift-dur: 62s; }
  .blob.b4 { left: -10vmax; bottom: -20vmax; background: radial-gradient(closest-side, oklch(0.62 0.20 262 / .42), transparent); --drift-dur: 44s; }
  @keyframes drift { to { transform: translate3d(6vmax, 4vmax, 0) rotate(18deg) scale(1.08); } }

  /* film grain kills gradient banding on 8-bit panels */
  .app-backdrop::after {
    content: ""; position: absolute; inset: 0; opacity: .07; mix-blend-mode: overlay;
    background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='180' height='180'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .6 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>");
  }

  /* pause ambient motion when it can't be seen or shouldn't run */
  :root[data-window-focused="false"] .blob,
  :root[data-fx="lite"] .blob,
  :root[data-motion="reduced"] .blob { animation-play-state: paused; }

  /* Glass mode: no colors at all; a neutral dimming scrim over the OS material */
  :root[data-material="glass"] .app-backdrop { background: oklch(0.12 0.01 285 / var(--glass-dim)); }
  :root[data-material="glass"] .app-backdrop > .blob { display: none; }
  :root[data-material="solid"] .app-backdrop > .blob { animation: none; opacity: .5; }
}
```

### 7.3 Base glass + three levels
```css
@layer glass {
  .glass {
    --g-tint: var(--glass-tint-2);
    --g-blur: var(--blur-2);
    --g-sat: var(--sat-2);
    --g-bright: 1;
    --g-shadow: var(--shadow-2);
    --g-radius: var(--r-island);
    position: relative;
    isolation: isolate;                 /* own stacking context for ::before/::after; not a backdrop root */
    border-radius: var(--g-radius);
    background: var(--g-tint);
    -webkit-backdrop-filter: blur(var(--g-blur)) saturate(var(--g-sat)) brightness(var(--g-bright));
            backdrop-filter: blur(var(--g-blur)) saturate(var(--g-sat)) brightness(var(--g-bright));
    box-shadow: var(--g-shadow), inset 0 1px 0 0 var(--rim-top), inset 0 0 0 1px var(--rim);
    color: var(--text-1);
    text-shadow: var(--text-shadow-glass);
  }
  @supports (corner-shape: squircle) {
    .glass:not(.glass--lens) { corner-shape: squircle; --g-radius-scale: 1.35; }  /* squircle reads smaller: bump radius */
    .glass:not(.glass--lens) { border-radius: calc(var(--g-radius) * var(--g-radius-scale)); }
  }

  /* specular rim: gradient ring that is brighter top-left (light at 135°) */
  .glass::before {
    content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none;
    border-radius: inherit; corner-shape: inherit;
    padding: 1px;
    background: var(--rim-light);
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
            mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
    opacity: .9;
  }

  /* L1 — sidebar: large, attached, calm. Dimmer than content (Linear 2026). No refraction. */
  .glass--1 {
    --g-tint: var(--glass-tint-1);
    --g-blur: var(--blur-1);
    --g-sat: var(--sat-1);
    --g-shadow: none;
    --g-radius: var(--r-island);
  }

  /* L2 — panels: scratchpad, settings sheet, main transcript island (near-solid = content-safe) */
  .glass--2 {
    --g-tint: var(--glass-tint-2);
    --g-blur: var(--blur-2);
    --g-sat: var(--sat-2);
    --g-shadow: var(--shadow-2);
    --g-radius: var(--r-island);
  }

  /* L3 — composer, popovers, menus, toasts: floating, interactive, most "liquid" */
  .glass--3 {
    --g-tint: var(--glass-tint-3);
    --g-blur: var(--blur-3);
    --g-sat: var(--sat-3);
    --g-bright: var(--bright-3);
    --g-shadow: var(--shadow-3);
    --g-radius: var(--r-popover);
  }
  .glass--3.composer { --g-radius: var(--r-composer); }
  .composer[data-over-content] { --g-shadow: var(--shadow-3), 0 0 0 1px oklch(0 0 0 / .25); } /* Apple: deeper shadow over text */

  /* L3 with lens refraction (see §8): --lens-url is set inline by useLiquidLens() */
  .glass--lens { --lens: var(--lens-url); }
  .glass--lens[data-lens-stale], :root[data-fx="lite"] .glass--lens { --lens: initial; } /* fall back to plain blur */
  .glass--3.glass--lens {
    -webkit-backdrop-filter: blur(var(--g-blur)) var(--lens,) saturate(var(--g-sat)) brightness(var(--g-bright));
            backdrop-filter: blur(var(--g-blur)) var(--lens,) saturate(var(--g-sat)) brightness(var(--g-bright));
  }

  /* tinted glass — only for primary emphasis (Apple: "avoid tinting all your elements") */
  .glass--tinted { background: linear-gradient(var(--glass-accent-tint), var(--glass-accent-tint)), var(--g-tint); }

  /* Performance mode lives in tokens: :root[data-fx="lite"] { --blur-1: 0px; --blur-2: 0px; --blur-3: 6px; }
     L1/L2 then render as tint-only (aurora is already soft), L3 keeps a light frost. */

  /* Forced colors (Windows High Contrast): drop all effects, use system colors */
  @media (forced-colors: active) {
    .glass { backdrop-filter: none; background: Canvas; color: CanvasText; border: 1px solid CanvasText; box-shadow: none; }
    .glass::before, .glass::after { display: none; }
  }
}
```
How the tinted-glass `background` works: the background is a 1-layer gradient made from a solid color, stacked over the tint. This avoids `color-mix` on translucent colors (which mixes alpha in an unintuitive way).

### 7.4 Pointer-following specular (L3 only, optional)
```css
.glass--3[data-specular]::after {
  content: ""; position: absolute; inset: 0; pointer-events: none; border-radius: inherit;
  background: radial-gradient(180px 120px at var(--mx, 30%) var(--my, -20%), oklch(1 0 0 / .14), transparent 70%);
  mix-blend-mode: plus-lighter;
  opacity: 0; transition: opacity 240ms var(--ease-out);
}
.glass--3[data-specular]:hover::after { opacity: 1; }
```
```ts
// one listener per element; rAF-throttled; writes 2 custom properties (small repaint of one pseudo layer)
export function bindSpecular(el: HTMLElement) {
  let raf = 0;
  const onMove = (e: PointerEvent) => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', `${e.clientX - r.left}px`);
      el.style.setProperty('--my', `${e.clientY - r.top}px`);
    });
  };
  el.addEventListener('pointermove', onMove, { passive: true });
  return () => { el.removeEventListener('pointermove', onMove); cancelAnimationFrame(raf); };
}
```

### 7.5 Legibility rules on glass
- Body text on glass is **text-1 or text-2 only**. text-3 is for metadata ≥12px. Never put accent-colored small text on glass; Microsoft gives the same rule for acrylic [S].
- Minimum tint α: L2 ≥ 0.6, L3 ≥ 0.5 in Liquid mode (§6.3). Increase-contrast raises both to ≥ 0.8.
- In Glass mode, add `text-shadow: 0 1px 2px oklch(0 0 0 / .45)` (already in tokens), make icons ≥1.5px stroke, and set `font-weight` ≥ 500 for labels.
- Don't put links inside glass paragraphs (acrylic guidance [S]). Use buttons/chips with fills instead.

### 7.6 Layout skeleton + scroll-edge effect
```css
.app { display: grid; grid-template-columns: var(--sidebar-w, 264px) 1fr auto; grid-template-rows: 1fr;
       gap: var(--gutter); height: 100vh; padding: var(--gutter); box-sizing: border-box; }
.sidebar  { /* .glass.glass--1 */ grid-column: 1; grid-row: 1; overflow: auto; }
.main     { /* .glass.glass--2 */ grid-column: 2; grid-row: 1; overflow: hidden; display: grid; grid-template-rows: 1fr; }
.scratch  { /* .glass.glass--2, dockable, width 360px */ grid-column: 3; grid-row: 1; }

/* The composer dock is a SIBLING of .main in the same grid cell, never its child:
   .main has backdrop-filter → it is a backdrop root, and a nested composer would only
   see .main's own pixels (no aurora behind the lens). See §3.2. */
.composer-layer { grid-column: 2; grid-row: 1; position: relative; z-index: 1; pointer-events: none; }

.transcript {
  overflow-y: auto; padding: 24px 24px 160px;          /* room under composer */
  /* Apple-style scroll edge: content dissolves before it reaches the composer */
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 132px), transparent calc(100% - 40px));
          mask-image: linear-gradient(to bottom, #000 calc(100% - 132px), transparent calc(100% - 40px));
}
.transcript > .column { max-width: 46rem; margin-inline: auto; }   /* ~70ch at 15px */

.composer-dock {           /* inside .composer-layer; bottom-center: [folder][file][ composer ] */
  position: absolute; inset-inline: 0; bottom: 16px;
  display: flex; justify-content: center; align-items: flex-end; gap: 8px; pointer-events: none;
}
.composer-dock > * { pointer-events: auto; }
.composer { width: min(46rem, 100% - 120px); min-height: 56px; padding: 8px; }
.dock-btn { width: 40px; height: 40px; border-radius: var(--r-pill); }  /* .glass.glass--3 droplets */
```
DOM order inside `.app`: `aside.sidebar`, `section.main` (holds `.transcript`), `div.composer-layer` (holds `.composer-dock`), `aside.scratch`.
- The composer then sees the full page backdrop: aurora, the island's tint, and the transcript.
- `overflow: hidden` on `.main` is not a backdrop-root trigger.
- The transcript mask makes the transcript a backdrop root for its *descendants*, so never put glass inside messages.

---

## 8. SVG refraction filter: working module + CSS fallback

Verified in Chromium 152 [V]: the map generator below (optimized version) produced identical output to the reference version and took **12.1 ms for 760×160** including PNG encoding. Visual tuning was done on a 360×120 r28 element.

### 8.1 `src/renderer/glass/lensMap.ts`
```ts
export interface LensParams {
  width: number;        // CSS px, element border-box (use offsetWidth/offsetHeight)
  height: number;
  radius: number;       // CSS px, circular corners (no corner-shape on lens surfaces)
  bezel?: number;       // px width of the refracting rim. Default min(26, h/4)
  thickness?: number;   // glass height multiplier. 1.2–1.6 looks right (tested 1.4)
  ior?: number;         // index of refraction. 1.5 = glass
}
export interface LensMap { url: string; scale: number; width: number; height: number; key: string }

const cache = new Map<string, LensMap>();
const CACHE_MAX = 32;

/** Rim-only displacement map: convex-squircle surface + Snell refraction (after kube.io). */
export function createLensMap(p: LensParams): LensMap {
  const w = Math.max(1, Math.round(p.width));
  const h = Math.max(1, Math.round(p.height));
  const r = Math.max(0, Math.min(p.radius, w / 2, h / 2));
  const bezel = Math.max(1, Math.min(p.bezel ?? Math.min(26, h / 4), w / 2, h / 2));
  const thickness = p.thickness ?? 1.4;
  const ior = p.ior ?? 1.5;
  const key = `${w}x${h}|${r}|${bezel}|${thickness}|${ior}`;
  const hit = cache.get(key);
  if (hit) return hit;

  // 1) 1-D profile LUT: lateral shift (px) as a function of normalized distance from the rim.
  const surf = (t: number) => Math.pow(1 - Math.pow(1 - t, 4), 0.25); // 0 at rim → 1 at flat top
  const N = 256;
  const lut = new Float32Array(N + 1);
  let maxShift = 0;
  for (let i = 0; i <= N; i++) {
    const t = Math.max(i / N, 0.02), e = 1e-3;
    const a = Math.min(1, t + e), b = Math.max(0, t - e);
    const slope = ((surf(a) - surf(b)) / (a - b)) * thickness;  // d(height)/d(distance)
    const th1 = Math.atan(slope);                                // incidence vs. surface normal
    const th2 = Math.asin(Math.sin(th1) / ior);                  // Snell: air → glass
    lut[i] = Math.tan(th1 - th2) * surf(t) * bezel * thickness;  // shift at the background plane
    if (lut[i] > maxShift) maxShift = lut[i];
  }
  if (maxShift === 0) maxShift = 1;

  // 2) Rasterize only the rim ring; interior stays neutral (128,128).
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'rgb(128,128,128)';
  ctx.fillRect(0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const hx = w / 2 - r, hy = h / 2 - r;
  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - h / 2, qy = Math.abs(py) - hy;
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - w / 2, qx = Math.abs(px) - hx;
      let dist: number, nx: number, ny: number;     // distance inside the edge, inward unit normal
      if (qx > 0 && qy > 0) {                       // corner arc
        const l = Math.hypot(qx, qy);
        dist = r - l; nx = (-qx / l) * Math.sign(px); ny = (-qy / l) * Math.sign(py);
      } else if (qx > qy) { dist = r - qx; nx = -Math.sign(px); ny = 0; }   // left/right edge
      else { dist = r - qy; nx = 0; ny = -Math.sign(py); }                  // top/bottom edge
      if (dist <= 0 || dist >= bezel) continue;
      const m = lut[Math.round((dist / bezel) * N)] / maxShift;           // 0..1
      const i = (y * w + x) * 4;
      d[i] = 128 + nx * m * 127;        // R = x  (Uint8ClampedArray rounds/clamps)
      d[i + 1] = 128 + ny * m * 127;    // G = y
    }
  }
  ctx.putImageData(img, 0, 0);

  const map: LensMap = { url: canvas.toDataURL('image/png'), scale: 2 * maxShift, width: w, height: h, key };
  cache.set(key, map);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return map;
}
```
The `scale` is `2·maxShift` because `feDisplacementMap` shifts by `scale·(C−0.5)` (§2.2).

### 8.2 `src/renderer/glass/useLiquidLens.tsx`
```tsx
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { createLensMap, type LensMap } from './lensMap';

let seq = 0;
export interface LensOptions { bezel?: number; thickness?: number; ior?: number; enabled?: boolean }

/** Attach to an element with class "glass glass--3 glass--lens". Renders its own <filter>. */
export function useLiquidLens<T extends HTMLElement>(opts: LensOptions = {}) {
  const { bezel, thickness = 1.4, ior = 1.5, enabled = true } = opts;
  const ref = useRef<T | null>(null);
  const [id] = useState(() => `lg-lens-${++seq}`);            // CSS-safe id for url(#…)
  const [map, setMap] = useState<LensMap | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !enabled) { setMap(null); return; }
    let timer = 0, raf = 0, lastKey = '';
    const build = () => {
      const w = el.offsetWidth, h = el.offsetHeight;            // layout size, ignores transforms
      if (!w || !h) return;
      const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
      const m = createLensMap({ width: w, height: h, radius, bezel, thickness, ior });
      lastKey = `${w}x${h}`;
      setMap(m);
      el.removeAttribute('data-lens-stale');
    };
    build();
    const ro = new ResizeObserver(() => {
      if (`${el.offsetWidth}x${el.offsetHeight}` === lastKey) return;
      el.setAttribute('data-lens-stale', '');                    // CSS drops to plain blur
      clearTimeout(timer);
      timer = window.setTimeout(() => { raf = requestAnimationFrame(build); }, 120);
    });
    ro.observe(el);
    return () => { ro.disconnect(); clearTimeout(timer); cancelAnimationFrame(raf); };
  }, [enabled, bezel, thickness, ior]);

  const style = map ? ({ '--lens-url': `url(#${id})` } as CSSProperties) : undefined;
  const defs: ReactElement | null = map && (
    <svg width="0" height="0" aria-hidden="true" focusable="false" style={{ position: 'absolute' }}>
      <filter id={id} filterUnits="userSpaceOnUse" x="0" y="0" width={map.width} height={map.height}
              colorInterpolationFilters="sRGB">
        <feImage href={map.url} x="0" y="0" width={map.width} height={map.height}
                 preserveAspectRatio="none" result="map" />
        <feDisplacementMap in="SourceGraphic" in2="map" scale={map.scale}
                           xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </svg>
  );
  return { ref, style, defs };
}
```
Usage:
```tsx
function Composer() {
  const lens = useLiquidLens<HTMLDivElement>({ thickness: 1.4 });
  return (
    <div ref={lens.ref} style={lens.style} className="glass glass--3 glass--lens composer" data-specular>
      {lens.defs}
      {/* chips row, textarea (field-sizing: content), model picker, send */}
    </div>
  );
}
```

### 8.3 CSS fallback (always present)
The `.glass--3.glass--lens` rule in §7.3 already *is* the fallback. When `--lens` is unset or `initial` (map not ready, resizing, Performance mode), `var(--lens,)` becomes empty and the declaration falls back to `blur() saturate() brightness()`. No `@supports` is needed or useful in Electron. If this code is ever reused on the web, gate it on engine detection (`'chrome' in window` / `navigator.userAgentData?.brands`), because `@supports` returns true in Safari [S DEV article].

### 8.4 Tuning notes [V]
- `thickness 2.5, bezel 34` on a 120px-tall element gives `scale ≈ 98`. That's far too strong: stripes bend almost 90° and you get "bowl" rings at the corners.
- `thickness 1.4, bezel 26` gives `scale ≈ 36`, which reads as Apple-like rim lensing.
- With no pre-blur, a steep rim shows stair-step aliasing. `blur(2px)` before `url()` removes it. In the composer, `--blur-3: 10px` already covers this.
- **Materialize** (Apple: modulate lensing instead of fading): on popover open, animate the `scale` attribute 0 → target over 220 ms (rAF or Motion's `animate()` on the `<feDisplacementMap>` element's `scale` attribute), in parallel with opacity/transform. That's cheap per kube.io [S].
- **Chromatic aberration (Prominent)**: three `feDisplacementMap`s with scales `s·0.96`, `s`, `s·1.04`. Isolate R/G/B with `feColorMatrix` and recombine with `feBlend mode="screen"` (or two `feComposite arithmetic`). About 3× cost. Composer only, off by default.

### 8.5 Optional: turbulence "ripple" (decorative, size-independent)
```html
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <filter id="lg-ripple" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
    <feTurbulence type="fractalNoise" baseFrequency="0.008 0.012" numOctaves="2" seed="7" result="noise"/>
    <feGaussianBlur in="noise" stdDeviation="2" result="soft"/>
    <feDisplacementMap in="SourceGraphic" in2="soft" scale="40" xChannelSelector="R" yChannelSelector="G"/>
  </filter>
</svg>
```
`backdrop-filter: url(#lg-ripple) blur(2px) saturate(160%)` was verified working in Chromium 152 [V]. Use it, for example, on the empty-state hero card or the settings preview tile. Don't use it on text-bearing chrome.

---

## 9. The "racing glow" around the app edges

### 9.1 Why SVG stroke and not conic-gradient
- The common recipe (rotating `conic-gradient` on a masked ring via `@property --angle`) sweeps at a constant **angle** [S web.dev, bejamas]. On a 16:10 window the light crawls along the long edges and whips around the short ones.
- A dashed stroke on a rounded `<rect>` with `pathLength="1000"` moves at a **constant speed along the perimeter** and follows `rx` exactly.
- CSS can set `x`, `y`, `width`, `height` and `rx` on the rect (SVG2 geometry properties), so it resizes with the window without JS [V].

### 9.2 Component (`src/renderer/fx/EdgeGlow.tsx`)
```tsx
import type { CSSProperties } from 'react';

export interface EdgeGlowProps { lapSeconds?: number; comets?: 1 | 2; quality?: 'high' | 'low' }

export function EdgeGlow({ lapSeconds = 6, comets = 1, quality = 'high' }: EdgeGlowProps) {
  const vars = { '--eg-lap': `${lapSeconds}s`, '--L': 160 } as CSSProperties;
  const Comet = ({ delay = 0 }: { delay?: number }) => (
    <g style={{ animationDelay: `${delay}s` } as CSSProperties}>
      {quality === 'high' && <rect className="eg-halo" pathLength={1000} />}
      <rect className="eg-core" pathLength={1000} />
    </g>
  );
  return (
    <svg className="edge-glow" aria-hidden="true" focusable="false" style={vars}>
      <defs>
        <linearGradient id="eg-grad" x1="0" y1="0" x2="1" y2="1">
          {/* hex in presentation attributes (safest parse); CSS can override stop-color per mode */}
          <stop offset="0" stopColor="#9749ff" />    {/* violet  */}
          <stop offset="0.35" stopColor="#f325c4" /> {/* magenta */}
          <stop offset="0.7" stopColor="#3c7dff" />  {/* blue    */}
          <stop offset="1" stopColor="#04d4f6" />    {/* cyan    */}
        </linearGradient>
      </defs>
      <rect className="eg-track" pathLength={1000} />
      <Comet />
      {comets === 2 && <Comet delay={-lapSeconds / 2} />}
    </svg>
  );
}
```
Because the gradient spans the window diagonally, the comet shifts violet → magenta → blue → cyan as it travels, at no extra cost.

### 9.3 CSS
```css
.edge-glow {
  position: fixed; inset: 0; width: 100%; height: 100%;
  pointer-events: none; z-index: 2147483000; overflow: visible;
  transition: opacity 300ms var(--ease-out);
}
.edge-glow rect { x: 1px; y: 1px; width: calc(100% - 2px); height: calc(100% - 2px);
                  rx: max(0px, calc(var(--r-window) - 1px)); fill: none; }
.edge-glow .eg-track { stroke: oklch(1 0 0 / .05); stroke-width: 1; }
.edge-glow .eg-core  { stroke: url(#eg-grad); stroke-width: 1.5; stroke-linecap: round; }
.edge-glow .eg-halo  { stroke: url(#eg-grad); stroke-width: 7; opacity: .5; filter: blur(5px); }
.edge-glow .eg-core, .edge-glow .eg-halo {
  stroke-dasharray: var(--L) calc(1000 - var(--L));
  animation: eg-race var(--eg-lap, 6s) linear infinite;
  animation-delay: inherit;                                  /* from the <g> for comet #2 */
}
/* head position h: dash covers [-offset, -offset+L] → offset = L - h; h: 0 → 1000 */
@keyframes eg-race { from { stroke-dashoffset: var(--L); } to { stroke-dashoffset: calc(var(--L) - 1000); } }

:root[data-glow="off"] .edge-glow { display: none; }
:root[data-window-focused="false"] .edge-glow { opacity: .35; }
:root[data-window-focused="false"] .edge-glow :is(.eg-core, .eg-halo) { animation-play-state: paused; }
:root[data-material="glass"] #eg-grad stop { stop-color: oklch(1 0 0); }  /* no colors in Glass mode */

/* Reduced motion: a still, full gradient outline instead of a moving light */
@media (prefers-reduced-motion: reduce) {
  .edge-glow :is(.eg-core, .eg-halo) { animation: none; stroke-dasharray: none; }
  .edge-glow .eg-core { opacity: .45; }
  .edge-glow .eg-halo { display: none; }
}
:root[data-motion="reduced"] .edge-glow :is(.eg-core, .eg-halo) { animation: none; stroke-dasharray: none; }
```
Verified in Chromium 152 [V]: `stroke-dasharray: var(--L) calc(1000 - var(--L))`, `var()` inside `@keyframes`, and the CSS-driven rect geometry all render. The glow traced the viewport edge and corners.

**Settings:** `Edge glow: Off | On` (default **Off**, it's opt-in), `Speed: 3–12 s per lap`, `Comets: 1 | 2`, `Quality: High (blurred halo) | Low`.

**Corner matching:**
- With the default (non-transparent) window, DWM rounds Windows 11 corners at 8px, so `--r-window: 8px` makes the ring hug the real corner. It switches to 0 when maximized or snapped (Microsoft [S]); the main process sends `maximize`/`unmaximize` over IPC.
- On macOS, user-tunable per window style.
- In a transparent-window variant, the shell draws its own corners and the same token drives both.

### 9.4 Performance note and fallback
- The dashoffset animation repaints an SVG the size of the window every frame. With a full-window damage rect, Chromium may redraw every backdrop-filtered surface under it every frame (inferred from the damage tracker behavior in §4.1, not measured in isolation). On the dev machine it was free (165 fps, §4.2).
- If it costs too much on iGPUs, use `quality: 'low'` (no `filter: blur` halo). Or switch to a **"comet of dots"**: 6–8 small elements on `offset-path: inset(1px round var(--r-window))` with staggered `offset-distance` animation. `offset-path: inset(… round …)` is supported in Chromium 152 [V]. Each frame then damages only a small region near the comet head instead of the whole window [R].

---

## 10. Transparent "Glass mode" (the user's design option 4)

**Goal:** the whole app becomes clear, blurry, liquid glass over the desktop, **without** the palette colors.

| Layer | Windows 11 22H2+ | macOS 13+ (Electron 44 minimum) | Linux |
|---|---|---|---|
| Desktop blur | `win.setBackgroundMaterial('acrylic')` ("only supported on Windows 11 22H2 and up"; values `auto/none/mica/acrylic/tabbed`) [S] | `win.setVibrancy('under-window' \| 'fullscreen-ui' \| 'hud')` + `visualEffectState: 'followWindow'` [S] | **None.** Electron/Chromium can't blur the desktop. Warp also has no blur on Linux [S] |
| Page background | `backgroundColor: '#00000000'`, `html, body { background: transparent }` | same | same |
| Our scrim | `.app-backdrop` = `oklch(0.12 0.01 285 / var(--glass-dim))`, default 0.45 | 0.45 | **0.62** (nothing to blur, so contrast comes from the scrim) |
| In-page glass | L1 sidebar: **no extra blur** (avoid layered acrylic seams [S]). L2/L3 keep `backdrop-filter`, which blurs page content only | same | same |
| Accents | White/neutral (`--accent: oklch(0.98 0 0)`), glow stops white | same | same |

Rules and caveats [R unless marked]:
- **Mode switching may need a new window.** `transparent` and the initial background can't be toggled at runtime, but `setBackgroundMaterial`/`setVibrancy` can. Whether Windows acrylic needs `transparent: true` on a frameless window in Electron 44 has to be verified in the window spike. Electron #39708 fixed frameless mica/acrylic; Inkdrop reported acrylic + frameless was not resizable in older versions [S]. If it does, Glass mode shows "Reopen window to apply".
- **Fall back automatically** when Windows *Transparency effects* is off (`nativeTheme.prefersReducedTransparency` / `prefers-reduced-transparency`), on Battery Saver (acrylic is turned off by the OS [S]), and when the window is inactive. Windows replaces background acrylic with a solid color for inactive windows [S], so expect that and don't fight it.
- Provide a **Glass dim** slider (25–75%) and an **Increase contrast** toggle (forces ≥ 0.72). Use the contrast table in §6.3 when picking the default.
- Apple says Clear glass is for "visually rich backgrounds" with bold content, and Regular and Clear "should never be mixed" [S]. In Glass mode, every surface switches to the clear tokens together.

---

## 11. Motion spec

### 11.1 Principles
1. Motion explains change: where something came from, where it went, what's active. It is never ambient decoration on interactive chrome (NN/g [S]).
2. Use springs for anything the user directly manipulates or opens (it feels "liquid"). Use eased tweens for fades and color.
3. Typing and streaming are never animated per token. Message entry is animated once.
4. Exits are faster than entries.
5. Reduced motion removes translation, scale, elasticity and looping. It keeps ≤150 ms opacity fades.

### 11.2 Tokens (`tokens.css`)
These follow Apple's `Spring(duration:bounce:)`: stiffness = (2π/d)², damping = 4π(1−bounce)/d, mass 1. That matches Apple's own example: d 0.5 / b 0.3 → stiffness 157.9, damping 17.6 [S Apple Spring docs]. Apple's `.snappy` base bounce is **0.15** with default duration **0.5** [S]. The `linear()` curves below were generated by simulating those springs and simplifying them (RDP, tolerance 0.0025). **A spring curve's shape depends only on bounce**, so reuse one curve at different durations.

```css
:root {
  /* tweens */
  --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-in: cubic-bezier(0.4, 0, 1, 1);
  --ease-in-out: cubic-bezier(0.65, 0, 0.35, 1);
  --dur-instant: 90ms;  --dur-fast: 140ms;  --dur-base: 200ms;  --dur-slow: 320ms;

  /* springs as CSS linear() — total duration is the time to settle within 0.1% */
  /* smooth: bounce 0 (critically damped). d=0.5s → 735ms */
  --spring-smooth: linear(0, 0.004 1.0%, 0.019 2.3%, 0.042 3.5%, 0.079 5.0%, 0.161 7.8%, 0.363 13.8%, 0.465 17.0%, 0.558 20.3%, 0.638 23.5%, 0.707 26.8%, 0.768 30.3%, 0.818 33.8%, 0.86 37.5%, 0.899 42.0%, 0.929 46.8%, 0.953 52.3%, 0.971 58.5%, 0.983 65.5%, 0.991 73.8%, 1);
  /* snappy: bounce 0.15 (Apple .snappy). d=0.5s → 697ms; d=0.32s → 446ms. overshoot 0.6% */
  --spring-snappy: linear(0, 0.006 1.3%, 0.025 2.8%, 0.056 4.3%, 0.095 5.8%, 0.19 8.8%, 0.411 15.0%, 0.512 18.0%, 0.61 21.3%, 0.696 24.5%, 0.763 27.5%, 0.823 30.8%, 0.871 34.0%, 0.912 37.5%, 0.944 41.3%, 0.97 45.5%, 0.988 50.2%, 1 55.8%, 1.006 68.0%, 1);
  /* bouncy: bounce 0.3. d=0.5s → 819ms. overshoot 4.6% */
  --spring-bouncy: linear(0, 0.008 1.3%, 0.029 2.5%, 0.062 3.8%, 0.113 5.3%, 0.216 7.8%, 0.483 13.5%, 0.593 16.0%, 0.701 18.8%, 0.786 21.3%, 0.857 23.8%, 0.919 26.5%, 0.967 29.3%, 1.003 32.3%, 1.022 34.5%, 1.036 37.0%, 1.043 39.8%, 1.046 42.8%, 1.042 47.3%, 1.014 61.5%, 1.003 70.5%, 0.998 82.3%, 1);
  /* jelly: bounce 0.42. d=0.55s → 1074ms. overshoot 10.7% — toggles/press release only */
  --spring-jelly: linear(0, 0.007 1.0%, 0.034 2.3%, 0.077 3.5%, 0.134 4.8%, 0.185 5.8%, 0.256 7.0%, 0.548 11.8%, 0.664 13.8%, 0.781 16.0%, 0.87 18.0%, 0.944 20.0%, 1.009 22.3%, 1.055 24.5%, 1.085 26.8%, 1.097 28.2%, 1.105 30.0%, 1.107 31.8%, 1.103 33.8%, 1.088 37.0%, 1.038 44.8%, 1.017 48.8%, 1 53.3%, 0.991 58.0%, 0.989 64.3%, 1 84.3%, 1);
}
@media (prefers-reduced-motion: reduce) {
  :root { --spring-smooth: var(--ease-out); --spring-snappy: var(--ease-out);
          --spring-bouncy: var(--ease-out); --spring-jelly: var(--ease-out); }
}
```
JS equivalents (Motion uses `visualDuration` + `bounce`, and per the Motion docs "bounce and duration are overridden if stiffness, damping or mass is set" [S]):
```ts
// src/renderer/motion/springs.ts
export const spring = {
  smooth: { type: 'spring', visualDuration: 0.38, bounce: 0 },
  snappy: { type: 'spring', visualDuration: 0.30, bounce: 0.15 },
  bouncy: { type: 'spring', visualDuration: 0.34, bounce: 0.30 },
  jelly:  { type: 'spring', visualDuration: 0.36, bounce: 0.42 },
} as const;
export const tween = {
  fadeIn:  { duration: 0.14, ease: [0.22, 1, 0.36, 1] },
  fadeOut: { duration: 0.12, ease: [0.4, 0, 1, 1] },
} as const;
```

### 11.3 Interaction table
| Interaction | Animated props | Spec | Reduced motion |
|---|---|---|---|
| Hover on rows/buttons | background, rim opacity | `--dur-fast` `--ease-out` | same |
| Press (buttons, droplets) | `scale(0.96)` | down 90 ms `--ease-out`; release `spring.jelly` | no scale |
| Active chat indicator (sidebar) | layout (Motion `layoutId="active-chat"`) | `spring.bouncy` | instant |
| Popover/menu open (folder, file, model picker) | `scale 0.94→1`, `opacity 0→1`, lens `scale 0→N`, `transform-origin` = anchor | transform `spring.snappy`; opacity 140 ms; lens 220 ms `--ease-out` | opacity 120 ms only |
| Popover close | `scale →0.97`, `opacity →0` | 160 ms `--ease-in` | opacity 100 ms |
| Droplet → popover morph | shared `layoutId` between the folder button and its popover | `spring.snappy` (Motion corrects border-radius distortion) | crossfade |
| Composer growth while typing | height | **Instant** (`field-sizing: content`). Never lag input | — |
| Attachment chip added | chip `scale 0.6→1` + goo merge (§11.5) | `spring.bouncy`, goo filter on for 450 ms only | fade |
| Sidebar collapse/expand | `transform: translateX` + main island layout | `spring.smooth` | instant |
| Scratchpad open/close | `translateX(16px)→0` + opacity | `spring.snappy` / 160 ms out | opacity |
| Switch chat | React 19.3 `<ViewTransition>` crossfade of the transcript | 180 ms `--ease-in-out` | none |
| New message (once) | `opacity 0→1`, `translateY(6px)→0` | 220 ms `--ease-out` | opacity |
| "AI is working" | 1.6 s gradient shimmer on the composer rim (`@property --angle`) | loop while streaming | static rim color |
| Toast | `translateY(12px)→0`, opacity | `spring.snappy`; out 160 ms | opacity |
| Edge glow | dash offset | 6 s linear loop (3–12 s setting) | static outline |
| Ambient aurora drift | transform | 44–62 s alternate `ease-in-out`, paused when unfocused | paused |

### 11.4 Library choice
- **`motion`** (successor of framer-motion, `import { motion, AnimatePresence, MotionConfig } from 'motion/react'`). It's the only dependency needed for layout, shared-element and spring work.
- npm today: `motion@14.1.0` (2026-10-09), `14.0.0` (2026-10-02), `13.4.6` (2026-09-29). Peer: `react ^18 || ^19` [V npm].
- **Recommendation: pin `13.4.6`.** It includes the AnimatePresence `mode="wait"` fix and 13.4.0's `AnimateView` (built on React 19.3 `ViewTransition`) [S changelog]. 14.0.0 only removed internal APIs, so moving to 14.x later is low-risk once it has aged.
- Wrap the app in `<MotionConfig reducedMotion={setting === 'system' ? 'user' : setting === 'reduced' ? 'always' : 'never'}>`. Per the Motion docs, `"user"` disables transform/layout animations but keeps opacity/color [S].
- Pure-CSS paths (no Motion) for popovers: `popover` attribute + anchor positioning + `@starting-style` + `transition-behavior: allow-discrete` with `--spring-snappy`. All supported in Chromium 152 [V]. Popovers render in the **top layer**, which also avoids backdrop-root problems (§3.2).

### 11.5 Gooey merge (metaball) snippet
```html
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <filter id="lg-goo" color-interpolation-filters="sRGB">
    <feGaussianBlur in="SourceGraphic" stdDeviation="8" result="b"/>
    <feColorMatrix in="b" mode="matrix"
      values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 18 -7" result="goo"/>
    <feComposite in="SourceGraphic" in2="goo" operator="atop"/>
  </filter>
</svg>
```
Apply `filter: url(#lg-goo)` to a **shape-only underlay** that holds the chip silhouettes plus a "nub" of the composer. Put chip text and icons on an unfiltered layer above, because the alpha threshold destroys color and text [S CSS-Tricks/Codrops]. Turn the filter on only for the ~450 ms merge, since `filter` makes the container a backdrop root and costs paint every frame.

---

## 12. Accessibility checklist
- [ ] Text on every glass level ≥ 4.5:1 against the worst-case backdrop (§6.3 table; re-run when tokens change).
- [ ] `prefers-reduced-transparency` → `data-material="solid"` (unless the user explicitly picked Glass; then show a hint). In main, also read `nativeTheme.prefersReducedTransparency` [S] and listen for `nativeTheme` `updated`.
- [ ] `prefers-contrast: more` → raised tints/rims (tokens §7.1). `forced-colors: active` → system colors, no effects.
- [ ] `prefers-reduced-motion` + an in-app override (System / Reduced / Full) → `MotionConfig.reducedMotion`, CSS spring tokens fall back to `--ease-out`, glow is static, aurora paused.
- [ ] Visible focus ring (`--focus-ring`) on every interactive element, including the folder/file droplets. Never rely on the specular hover alone.
- [ ] Hit targets ≥ 32px (dock droplets 40px). Controls don't hide or show based on context (NN/g [S]).
- [ ] Decorative SVGs (`edge-glow`, filter hosts) get `aria-hidden="true" focusable="false"`.

## 13. Implementation checklist (files) [R]
```
src/renderer/styles/tokens.css      §7.1 + §11.2
src/renderer/styles/glass.css       §7.2–7.6
src/renderer/glass/lensMap.ts       §8.1
src/renderer/glass/useLiquidLens.tsx§8.2
src/renderer/glass/specular.ts      §7.4
src/renderer/fx/EdgeGlow.tsx (+css)  §9
src/renderer/fx/GooDefs.tsx         §11.5
src/renderer/motion/springs.ts      §11.2
src/renderer/appearance/effective.ts  computes data-* from settings + matchMedia + IPC (focus, maximize, battery)
main: window state IPC (focus/blur, maximize/unmaximize), powerMonitor battery, nativeTheme.prefersReducedTransparency,
      setBackgroundMaterial / setVibrancy for Glass mode; CSP img-src 'self' data:
```
Settings surface (Appearance):
- **Material**: Auto / Liquid / Glass / Solid
- **Theme**: System / Dark / Light
- **Accent hue**: slider limited to h 240–350
- **Edge glow**: Off/On, speed, comets, quality
- **Living background**: On/Off
- **Glass dim**
- **Performance mode**: Auto / On / Off
- **Motion**: System / Reduced / Full
- **Increase contrast**

---

## Sources
- Apple WWDC25 #219 "Meet Liquid Glass" — https://developer.apple.com/videos/play/wwdc2025/219/
- Apple HIG — Materials (Liquid Glass regular/clear, 35% dimming) — https://developer.apple.com/design/human-interface-guidelines/materials (data: https://developer.apple.com/tutorials/data/design/human-interface-guidelines/materials.json)
- Apple SwiftUI `Spring` / `snappy(duration:extraBounce:)` — https://developer.apple.com/documentation/swiftui/spring · https://developer.apple.com/documentation/swiftui/spring/snappy(duration:extraBounce:)
- Wikipedia — Liquid Glass — https://en.wikipedia.org/wiki/Liquid_Glass
- kube.io — Liquid Glass in the browser (Snell, displacement maps, Chromium-only backdrop) — https://kube.io/blog/liquid-glass-css-svg/
- Aave — Building Glass for the Web — https://aave.com/design/building-glass-for-the-web
- LogRocket — How to create liquid glass effects with CSS and SVG (Dec 2025) — https://blog.logrocket.com/how-create-liquid-glass-effects-css-and-svg/
- DEV — Liquid Glass on the Web: 6 ways — https://dev.to/devyatov/liquid-glass-on-the-web-6-ways-to-build-it-with-css-and-svg-3m07
- rdev/liquid-glass-react — https://github.com/rdev/liquid-glass-react
- MDN — backdrop-filter (Backdrop Root) — https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/backdrop-filter
- MDN — prefers-reduced-transparency — https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-transparency
- Chrome — prefers-reduced-transparency (Chrome 118) — https://developer.chrome.com/blog/css-prefers-reduced-transparency
- Chrome — linear() easing — https://developer.chrome.com/docs/css-ui/css-linear-easing-function
- Chrome — HTML-in-Canvas origin trial — https://developer.chrome.com/blog/html-in-canvas-origin-trial
- WebKit bug 245510 (backdrop-filter url() unsupported) — https://bugs.webkit.org/show_bug.cgi?id=245510
- WebKit bug 302256 (backdrop-filter during view transitions) — https://bugs.webkit.org/show_bug.cgi?id=302256
- Mozilla bugs 1961378 / 1972363 — https://bugzilla.mozilla.org/show_bug.cgi?id=1961378 · https://bugzilla.mozilla.org/show_bug.cgi?id=1972363
- Blink intent: Backdrop Filter (Backdrop Root) — https://groups.google.com/a/chromium.org/g/blink-dev/c/GRl1_Qy97jM/m/h7v1qIDsBwAJ
- Chromium `cc/trees/damage_tracker.cc` — https://chromium.googlesource.com/chromium/src.git/+/main/cc/trees/damage_tracker.h
- Chromium commit (2D scale effect node breaks backdrop filter descendants) — https://chromium.googlesource.com/chromium/src.git/+/63653a6b078897e39022b43d593047cbade93536
- Josh W. Comeau — Next-level frosted glass with backdrop-filter — https://joshwcomeau.com/css/backdrop-filter
- web.dev — CSS border animations — https://web.dev/articles/css-border-animations
- Bejamas — CSS animated gradient border — https://bejamas.io/blog/css-animated-gradient-border/
- Smashing — corner-shape (Mar 2026) — https://www.smashingmagazine.com/2026/03/beyond-border-radius-css-corner-shape-property-ui/
- CSS-Tricks — The Gooey Effect — https://css-tricks.com/?p=195076 · Codrops — https://tympanus.net/codrops/2015/03/10/creative-gooey-effects/
- Electron 44.0 release — https://electronjs.org/blog/electron-44-0
- Electron BaseWindow options / BrowserWindow (setBackgroundMaterial: Win11 22H2+) — https://www.electronjs.org/docs/latest/api/structures/base-window-options · https://www.electronjs.org/docs/latest/api/browser-window
- Electron custom window styles (transparent window limitations) — https://www.electronjs.org/docs/latest/tutorial/custom-window-styles
- Electron nativeTheme (prefersReducedTransparency) — https://www.electronjs.org/docs/latest/api/native-theme
- electron/electron #40515 (transparency black on ~5% of Windows) — https://github.com/electron/electron/issues/40515
- Electron commit "fix: frameless mica/acrylic windows (#39708)" — https://ayakael.net/mirrors/electron/commit/d1827941790f23b241ef3f234a9782750ac97e8d
- Inkdrop forum — acrylic + frameless not resizable — https://forum.inkdrop.app/t/lag-when-resizing-the-window-with-acrylic-background/4011
- Microsoft — Acrylic material — https://learn.microsoft.com/en-us/windows/apps/design/style/acrylic
- Microsoft — Geometry in Windows 11 (8px/4px radii) — https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/geometry
- Microsoft — Apply rounded corners (not rounded when maximized/snapped/VM) — https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/ui/apply-rounded-corners
- Warp — Size, opacity & blurring — https://docs.warp.dev/terminal/appearance/size-opacity-blurring · Custom themes — https://docs.warp.dev/terminal/appearance/custom-themes
- Linear — "A calmer interface for a product in motion" (Mar 2026) — https://linear.app/now/behind-the-latest-design-refresh · How we redesigned the Linear UI — https://linear.app/blog/how-we-redesigned-the-linear-ui
- Raycast — The New Raycast (May 2026) — https://raycast.com/blog/the-new-raycast
- Arc design-system analysis (third party) — https://open-design.ai/plugins/design-system-arc/
- Zed — Configuring Zed — https://zed.dev/docs/configuring-zed
- Cursor 2.0 coverage / forum — https://www.thurrott.com/?p=328997 · https://forum.cursor.com/t/cursor-2-0-how-do-you-move-the-primary-sidebar-to-the-left/139895
- Vercel Geist — Materials — https://vercel.com/geist/materials
- Anthropic — Redesigning Claude Code on desktop (Apr 2026) — https://claude.com/resources/articles/claude-code-desktop-redesign
- AIUX Playground — ChatGPT composer teardown — https://aiuxplayground.com/teardowns/chatgpt/composer · OpenAI macOS release notes — https://help-lb.openai.com/en/articles/9703738-chatgpt-macos-app-release-notes
- Tahoe window corners — https://mjtsai.com/blog/2025/10/16/tahoe-window-corners · https://forum.sublimetext.com/t/can-we-expect-recompiled-builds-for-macos-tahoe-soon/77165
- NN/g — Liquid Glass Is Cracked (Oct 2025) — https://www.nngroup.com/articles/liquid-glass/
- Infinum — iOS 26 Liquid Glass accessibility — https://infinum.com/blog/apples-ios-26-liquid-glass-sleek-shiny-and-questionably-accessible/
- React 19.3 (ViewTransition stable) — https://react.dev/blog/2026/09/09/react-19-3
- Motion — transitions / accessibility / changelog — https://motion.dev/docs/react-transitions · https://motion.dev/docs/react-accessibility · https://github.com/motiondivision/motion/blob/main/CHANGELOG.md
