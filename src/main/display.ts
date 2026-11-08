import { screen, type Rectangle } from 'electron'

// Optional display targeting, used for test runs so the app doesn't open on
// the main monitor (`npm run dev:test`):
//   --prism-display=secondary  or  PRISM_DISPLAY=secondary   largest non-primary display
//   --prism-display=<n>        or  PRISM_DISPLAY=<n>         display by index in screen.getAllDisplays()
// When unset, the window opens on the primary display (or its saved bounds).
// Not --display: Chromium on Linux reads that as the X11 display to connect to.

function requestedDisplay(): string | undefined {
  const prefixes = ['--prism-display=']
  // the old spelling still works where Chromium does not claim it
  if (process.platform !== 'linux') prefixes.push('--display=')
  let value: string | undefined
  for (const prefix of prefixes) {
    const flag = process.argv.find((a) => a.startsWith(prefix))
    if (flag) {
      value = flag.slice(prefix.length)
      break
    }
  }
  return (value ?? process.env.PRISM_DISPLAY)?.trim().toLowerCase() || undefined
}

export function targetWorkArea(): Rectangle | null {
  const want = requestedDisplay()
  if (!want) return null

  const all = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()

  if (want === 'secondary') {
    const others = all
      .filter((d) => d.id !== primary.id)
      .sort((a, b) => b.workArea.width * b.workArea.height - a.workArea.width * a.workArea.height)
    return (others[0] ?? primary).workArea
  }

  const index = Number.parseInt(want, 10)
  return Number.isInteger(index) && all[index] ? all[index].workArea : null
}

/** Center a window of the given size inside a work area, shrinking it to fit. */
export function centerIn(area: Rectangle, width: number, height: number): Rectangle {
  const w = Math.min(width, area.width - 40)
  const h = Math.min(height, area.height - 40)
  return {
    x: Math.round(area.x + (area.width - w) / 2),
    y: Math.round(area.y + (area.height - h) / 2),
    width: w,
    height: h
  }
}
