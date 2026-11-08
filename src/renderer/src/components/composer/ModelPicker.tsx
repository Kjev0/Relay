import { Fragment, useEffect } from 'react'
import { ChevronDown, Plus, SlidersHorizontal } from 'lucide-react'
import { resolveModel, useApp } from '../../store/app'
import { OPEN_MODEL_MENU_EVENT } from '../chat/Welcome'
import { formatTokens, modelLabel } from '../../lib/format'
import { Button, Menu, MenuItem, MenuLabel, MenuSeparator, usePopoverState } from '../ui'

/**
 * Model menu in the bar's bottom row. The trigger shows the model id the next message will use;
 * the menu lists every enabled provider's models under the provider's name.
 */
export function ModelPicker() {
  const menu = usePopoverState()
  const chat = useApp((s) => s.activeChat)
  const settings = useApp((s) => s.settings)
  const providers = useApp((s) => s.providers)
  const current = resolveModel(chat, settings, providers)
  const enabled = providers.filter((p) => p.enabled)
  const s = useApp.getState
  const hasEnabled = enabled.length > 0
  const { setOpen } = menu

  // Welcome's "Choose a model" asks for this menu; claiming the event stops it from opening Settings
  useEffect(() => {
    if (!hasEnabled) return
    const onOpen = (e: Event) => {
      e.preventDefault()
      setOpen(true)
    }
    window.addEventListener(OPEN_MODEL_MENU_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_MODEL_MENU_EVENT, onOpen)
  }, [hasEnabled, setOpen])

  if (!hasEnabled) {
    return (
      <Button variant="ghost" icon={Plus} className="composer-pick" onClick={() => s().openSettings('providers')}>
        Add a provider
      </Button>
    )
  }

  const provider = current ? enabled.find((p) => p.id === current.providerId) : undefined

  return (
    <>
      <Button
        ref={menu.anchorRef}
        variant="ghost"
        iconEnd={ChevronDown}
        className="composer-pick composer-pick--model"
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-label={current ? `Model: ${current.modelId}${provider ? ` from ${provider.name}` : ''}` : 'Choose a model'}
        onClick={menu.toggle}
      >
        {current ? <span className="mono-id">{current.modelId}</span> : 'Choose a model'}
      </Button>
      <Menu
        open={menu.open}
        onClose={menu.close}
        anchorRef={menu.anchorRef}
        placement="top"
        align="start"
        aria-label="Model"
        className="composer-pop composer-menu composer-menu--model"
      >
        {enabled.map((p, i) => (
          <Fragment key={p.id}>
            {i > 0 && <MenuSeparator />}
            <MenuLabel>{p.name}</MenuLabel>
            {p.models.length === 0 ? (
              <MenuItem disabled>No models listed yet</MenuItem>
            ) : (
              p.models.map((m) => (
                <MenuItem
                  key={m.id}
                  radio
                  checked={current?.providerId === p.id && current.modelId === m.id}
                  hint={m.contextWindow ? formatTokens(m.contextWindow) : undefined}
                  onSelect={() => void s().setModel({ providerId: p.id, modelId: m.id })}
                >
                  {modelLabel(m)}
                </MenuItem>
              ))
            )}
          </Fragment>
        ))}
        <MenuSeparator />
        <MenuItem icon={SlidersHorizontal} onSelect={() => s().openSettings('providers')}>
          Manage providers
        </MenuItem>
      </Menu>
    </>
  )
}
