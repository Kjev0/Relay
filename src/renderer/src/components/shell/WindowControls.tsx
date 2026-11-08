import { api } from '../../lib/bridge'

/**
 * Custom minimize / maximize-restore / close caption buttons for Windows and Linux (46x36 each).
 * Glyphs are 10px hairline paths like the native ones. Close turns the danger color on hover.
 */
export function WindowControls({ maximized }: { maximized: boolean }) {
  return (
    <div className="wc-group" role="group" aria-label="Window">
      <button type="button" className="wc" aria-label="Minimize" onClick={() => void api.window.minimize()}>
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0.5 5.5h9" />
        </svg>
      </button>
      <button
        type="button"
        className="wc"
        aria-label={maximized ? 'Restore' : 'Maximize'}
        onClick={() => void api.window.toggleMaximize()}
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" />
            <rect x="0.5" y="2.5" width="7" height="7" rx="1" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" rx="1" />
          </svg>
        )}
      </button>
      <button type="button" className="wc wc--close" aria-label="Close" onClick={() => void api.window.close()}>
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0.75 0.75l8.5 8.5M9.25 0.75l-8.5 8.5" />
        </svg>
      </button>
    </div>
  )
}
