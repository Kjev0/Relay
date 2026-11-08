// Clipboard helper shared by the transcript's Copy buttons.

import { useEffect, useRef, useState } from 'react'
import { useApp } from '../../store/app'

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // the async clipboard API rejects while the document is not focused; the old path still works there
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    area.remove()
    return ok
  }
}

/** Copies text and raises a short-lived flag so the button can show a check mark. */
export function useCopy(timeout = 1400): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = (text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) {
        useApp.getState().pushNotice({ level: 'error', text: 'Could not copy to the clipboard.' })
        return
      }
      setCopied(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), timeout)
    })
  }
  return [copied, copy]
}
