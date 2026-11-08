import { Brain, ChevronDown, Gauge, Leaf, Minus, Rocket, Zap, type LucideIcon } from 'lucide-react'
import type { Effort } from '@shared/types'
import { useApp } from '../../store/app'
import { Button, Menu, MenuItem, Tooltip, usePopoverState } from '../ui'

interface EffortInfo {
  effort: Effort
  label: string
  description: string
  icon: LucideIcon
}

const LEVELS: EffortInfo[] = [
  { effort: 'none', label: 'Off', description: 'No reasoning. Fastest, cheapest.', icon: Minus },
  { effort: 'low', label: 'Low', description: 'Short thinking before replying.', icon: Leaf },
  { effort: 'medium', label: 'Medium', description: 'Balanced thinking budget.', icon: Gauge },
  { effort: 'high', label: 'High', description: 'Longer thinking before replying.', icon: Brain },
  { effort: 'max', label: 'Max', description: 'Longest thinking the model allows.', icon: Rocket }
]

/** Reasoning-effort menu in the bar's bottom row. Writes to the global agent setting. */
export function EffortPicker() {
  const menu = usePopoverState()
  const effort = useApp((s) => s.settings?.agent.effort ?? 'high')
  const info = LEVELS.find((e) => e.effort === effort) ?? LEVELS[3]!

  return (
    <>
      <Tooltip content="Reasoning effort" describe={false}>
        <Button
          ref={menu.anchorRef}
          variant="ghost"
          icon={info.icon ?? Zap}
          iconEnd={ChevronDown}
          className="composer-pick composer-pick--effort"
          aria-haspopup="menu"
          aria-expanded={menu.open}
          aria-label={`Reasoning effort: ${info.label}`}
          onClick={menu.toggle}
        >
          {info.label}
        </Button>
      </Tooltip>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        placement="top"
        align="start"
        aria-label="Reasoning effort"
        className="composer-pop composer-menu composer-menu--effort"
      >
        {LEVELS.map((e) => (
          <MenuItem
            key={e.effort}
            radio
            checked={e.effort === effort}
            description={e.description}
            onSelect={() => {
              if (e.effort !== effort) void useApp.getState().updateSettings({ agent: { effort: e.effort } })
            }}
          >
            {e.label}
          </MenuItem>
        ))}
      </Menu>
    </>
  )
}
