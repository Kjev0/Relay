import { ChevronDown, Eye, FilePen, Hand, ShieldAlert, type LucideIcon } from 'lucide-react'
import type { PermissionMode } from '@shared/types'
import { useApp } from '../../store/app'
import { useHotkeys } from '../../lib/useHotkeys'
import { cx, Button, Menu, MenuItem, Tooltip, usePopoverState } from '../ui'

interface ModeInfo {
  mode: PermissionMode
  label: string
  description: string
  icon: LucideIcon
}

// Order runs from most to least careful; Full access sits last and reads as dangerous
const MODES: ModeInfo[] = [
  { mode: 'ask', label: 'Ask before changes', description: 'Asks before editing files or running commands', icon: Hand },
  { mode: 'auto-edit', label: 'Auto-accept edits', description: 'Edits files in your folders, asks before commands', icon: FilePen },
  { mode: 'read-only', label: 'Read only', description: 'Reads and plans. Writes only to the scratchpad', icon: Eye },
  { mode: 'yolo', label: 'Full access', description: 'Edits files and runs commands without asking', icon: ShieldAlert }
]

const SHORTCUT = 'Mod+Shift+M'

/** Permission mode menu in the bar's bottom row. Changing it before the first message creates the chat. */
export function ModePicker() {
  const menu = usePopoverState()
  const mode = useApp((s) => s.activeChat?.permissionMode ?? s.settings?.agent.defaultPermissionMode ?? 'ask')
  const info = MODES.find((m) => m.mode === mode) ?? MODES[0]!
  const danger = mode === 'yolo'

  useHotkeys([{ combo: SHORTCUT, handler: menu.toggle, allowInInputs: true }])

  return (
    <>
      <Tooltip content="Permission mode" shortcut={SHORTCUT} describe={false}>
        <Button
          ref={menu.anchorRef}
          variant="ghost"
          icon={info.icon}
          iconEnd={ChevronDown}
          className={cx('composer-pick composer-pick--mode', danger && 'is-danger')}
          aria-haspopup="menu"
          aria-expanded={menu.open}
          aria-label={`Permission mode: ${info.label}`}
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
        aria-label="Permission mode"
        className="composer-pop composer-menu composer-menu--mode"
      >
        {MODES.map((m) => (
          <MenuItem
            key={m.mode}
            radio
            checked={m.mode === mode}
            danger={m.mode === 'yolo'}
            description={m.description}
            onSelect={() => {
              if (m.mode !== mode) void useApp.getState().setPermissionMode(m.mode)
            }}
          >
            {m.label}
          </MenuItem>
        ))}
      </Menu>
    </>
  )
}
