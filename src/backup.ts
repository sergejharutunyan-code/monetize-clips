import type { Clip, StylePreset, Trend } from './types'

/**
 * A backup of everything that is text: videos (plots, captions, post status),
 * saved trends and your styles. Video and audio files stay on the device that
 * made them, and API keys are never included.
 */
export interface Backup {
  app: 'clipforge'
  version: 2
  exportedAt: string
  videos: Clip[]
  trends: Trend[]
  styles: StylePreset[]
  defaultStyleId: string
}

export function makeBackup(videos: Clip[], trends: Trend[], styles: StylePreset[], defaultStyleId: string): Blob {
  const data: Backup = {
    app: 'clipforge',
    version: 2,
    exportedAt: new Date().toISOString(),
    videos,
    trends,
    styles: styles.filter((s) => !s.builtIn),
    defaultStyleId,
  }
  return new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' })
}

export async function readBackup(file: File): Promise<Backup> {
  let data: Partial<Backup>
  try {
    data = JSON.parse(await file.text())
  } catch {
    throw new Error('That file is not a ClipForge backup.')
  }
  if (data.app !== 'clipforge' || !Array.isArray(data.videos)) throw new Error('That file is not a ClipForge backup.')
  return {
    app: 'clipforge',
    version: 2,
    exportedAt: String(data.exportedAt ?? ''),
    videos: data.videos.filter((v) => v && typeof v.id === 'string' && typeof v.title === 'string'),
    trends: Array.isArray(data.trends) ? data.trends.filter((t) => t && typeof t.title === 'string') : [],
    styles: Array.isArray(data.styles) ? data.styles.filter((s) => s && typeof s.id === 'string' && typeof s.look === 'string' && s.caption) : [],
    defaultStyleId: String(data.defaultStyleId ?? ''),
  }
}
