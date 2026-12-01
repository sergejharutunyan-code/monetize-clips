import { useEffect, useState } from 'react'

// "Add to home screen": browsers that support it (Chrome, Edge, Samsung
// Internet) announce it with beforeinstallprompt; iPhone and iPad use the
// Share menu instead.

interface InstallPrompt extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferred: InstallPrompt | null = null
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((f) => f())

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault()
  deferred = e as InstallPrompt
  notify()
})
window.addEventListener('appinstalled', () => {
  deferred = null
  notify()
})

const standalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true

export function useInstall() {
  const [, force] = useState(0)
  useEffect(() => {
    const f = () => force((n) => n + 1)
    listeners.add(f)
    return () => {
      listeners.delete(f)
    }
  }, [])
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  return {
    installed: standalone(),
    canInstall: Boolean(deferred) && !standalone(),
    /** iPhone/iPad: no install button; tell people about Share → Add to Home Screen. */
    iosHint: ios && !standalone(),
    install: async () => {
      if (!deferred) return
      await deferred.prompt()
      await deferred.userChoice.catch(() => null)
      deferred = null
      notify()
    },
  }
}
