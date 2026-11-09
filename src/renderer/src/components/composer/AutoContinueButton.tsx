// Composer > auto-continue on decline. A toggle: when on, a declined reply gets
// "Continue." sent automatically (store/app.ts maybeAutoContinue).

import { FastForward } from 'lucide-react'
import { useApp } from '../../store/app'
import { IconButton } from '../ui'

export function AutoContinueButton() {
  const on = useApp((s) => !!s.settings?.agent.autoContinue.onDecline)
  return (
    <IconButton
      icon={FastForward}
      size="sm"
      active={on}
      label={on ? 'Auto-continue on decline is on' : 'Auto-continue when the model declines'}
      tooltipPlacement="top"
      onClick={() => void useApp.getState().updateSettings({ agent: { autoContinue: { onDecline: !on } } })}
    />
  )
}
