import { Fragment } from 'react'
import { ChevronDown, Users } from 'lucide-react'
import { useApp } from '../../store/app'
import { formatTokens, modelLabel } from '../../lib/format'
import { Button, Menu, MenuItem, MenuLabel, MenuSeparator, usePopoverState } from '../ui'

/**
 * Optional second "partner" model for two-model collaboration. Trimmed from ModelPicker:
 * it reads the active chat's partnerProviderId/partnerModelId directly (not resolveModel),
 * and a "None" item clears it. Hidden until the chat has an enabled provider to pair with.
 */
export function PartnerModelPicker() {
  const menu = usePopoverState()
  const chat = useApp((s) => s.activeChat)
  const providers = useApp((s) => s.providers)
  const enabled = providers.filter((p) => p.enabled)
  const s = useApp.getState

  if (!chat || enabled.length === 0) return null

  const partnerId = chat.partnerModelId || ''
  const partnerProvider = chat.partnerProviderId || ''
  const current = partnerId ? partnerId : null

  return (
    <>
      <Button
        ref={menu.anchorRef}
        variant="ghost"
        icon={current ? undefined : Users}
        iconEnd={ChevronDown}
        className="composer-pick composer-pick--model"
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-label={current ? `Partner model: ${current}` : 'Add a partner model'}
        onClick={menu.toggle}
      >
        {current ? <span className="mono-id">{current}</span> : 'Partner'}
      </Button>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        placement="top"
        align="start"
        aria-label="Partner model"
        className="composer-pop composer-menu composer-menu--model"
      >
        <MenuItem radio checked={!current} onSelect={() => void s().setPartnerModel(null)}>
          None
        </MenuItem>
        {enabled.map((p) => (
          <Fragment key={p.id}>
            <MenuSeparator />
            <MenuLabel>{p.name}</MenuLabel>
            {p.models.length === 0 ? (
              <MenuItem disabled>No models listed yet</MenuItem>
            ) : (
              p.models.map((m) => (
                <MenuItem
                  key={m.id}
                  radio
                  checked={partnerProvider === p.id && partnerId === m.id}
                  hint={m.contextWindow ? formatTokens(m.contextWindow) : undefined}
                  onSelect={() => void s().setPartnerModel({ providerId: p.id, modelId: m.id })}
                >
                  {modelLabel(m)}
                </MenuItem>
              ))
            )}
          </Fragment>
        ))}
      </Menu>
    </>
  )
}
