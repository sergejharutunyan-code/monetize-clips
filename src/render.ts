// The assembly engine: plays generated clips in order onto a canvas, burns in
// captions, word-by-word subtitles and the title card, mixes the clips' sound,
// a voiceover and background music (ducked under the voice), and records the
// result into one video file — as MP4 via WebCodecs where the browser can
// encode H.264 + AAC, otherwise with MediaRecorder.

import type { AspectRatio } from './types'
import type { CaptionStyle } from '../shared/studio.mjs'

export type Quality = '1080p' | '720p'

/** Output frame size. 1080p is what the platforms recommend for vertical video. */
export function targetDims(ratio: AspectRatio, quality: Quality = '1080p'): { w: number; h: number } {
  const short = quality === '1080p' ? 1080 : 720
  const long = quality === '1080p' ? 1920 : 1280
  if (ratio === '9:16') return { w: short, h: long }
  if (ratio === '16:9') return { w: long, h: short }
  return { w: short, h: short }
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))

// ---------------------------------------------------------------- timing of text

export interface CaptionCue {
  start: number
  end: number
  text: string
}

/** One spoken word, and which on-screen group of words it belongs to. */
export interface WordCue extends CaptionCue {
  group: number
}

export interface Overlay {
  captions: CaptionCue[]
  /** Spoken subtitles, word by word. */
  words?: WordCue[]
  hook?: { text: string; until: number } | null
  style: CaptionStyle
}

/** Captions on the final timeline, from the plot's scenes scaled to the actual length. */
export function captionsFromScenes(
  scenes: { start: number; duration: number; onScreenText: string }[],
  plotSeconds: number,
  actualSeconds: number,
): CaptionCue[] {
  const k = plotSeconds > 0 ? actualSeconds / plotSeconds : 1
  return scenes
    .filter((s) => s.onScreenText.trim())
    .map((s) => ({ start: s.start * k, end: (s.start + s.duration) * k, text: s.onScreenText.trim() }))
}

/**
 * Word timings for subtitles: each scene's narration is spread over that
 * scene's time, longer words and pauses after punctuation taking longer, all
 * scaled to `span` seconds (the voiceover's length when there is one).
 * Words are grouped two to four at a time, breaking at punctuation.
 */
export function wordsFromScenes(
  scenes: { start: number; duration: number; narration: string }[],
  plotSeconds: number,
  span: number,
): WordCue[] {
  const k = plotSeconds > 0 ? span / plotSeconds : 1
  const out: WordCue[] = []
  let group = 0
  for (const s of scenes) {
    const tokens = s.narration.split(/\s+/).filter(Boolean)
    if (!tokens.length) continue
    const weight = (w: string) => 1.2 + w.replace(/[^\p{L}\p{N}]/gu, '').length * 0.18 + (/[.!?…]$/.test(w) ? 1.4 : /[,;:—–-]$/.test(w) ? 0.7 : 0)
    const weights = tokens.map(weight)
    const sum = weights.reduce((a, b) => a + b, 0)
    const from = s.start * k + 0.05
    const len = Math.max(0.2, s.duration * k - 0.1)
    let t = from
    let inGroup = 0
    group++
    tokens.forEach((w, i) => {
      const d = (weights[i] / sum) * len
      out.push({ start: t, end: t + d, text: w, group })
      t += d
      inGroup++
      if ((inGroup >= 3 && i < tokens.length - 1) || /[.!?…,;:]$/.test(w)) {
        group++
        inGroup = 0
      }
    })
  }
  return out
}

// ---------------------------------------------------------------- drawing

const FONTS: Record<CaptionStyle['font'], string> = {
  block: '900 {s}px "Arial Black", "Helvetica Neue", Impact, system-ui, sans-serif',
  rounded: '800 {s}px ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", system-ui, sans-serif',
  marker: '700 {s}px "Marker Felt", "Chalkboard SE", "Comic Sans MS", system-ui, sans-serif',
}
const font = (s: CaptionStyle, size: number) => FONTS[s.font].replace('{s}', String(Math.round(size)))

function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const w of text.split(/\s+/).filter(Boolean)) {
    const test = line ? `${line} ${w}` : w
    if (ctx.measureText(test).width > maxW && line) {
      lines.push(line)
      line = w
    } else {
      line = test
    }
  }
  if (line) lines.push(line)
  return lines
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

/** One block of text in the house caption style. `pop` (0…1) animates it in. */
function drawText(
  ctx: CanvasRenderingContext2D,
  raw: string,
  cx: number,
  cy: number,
  size: number,
  maxW: number,
  s: CaptionStyle,
  pop: number,
  boxColor?: string,
) {
  const text = s.uppercase ? raw.toUpperCase() : raw
  ctx.save()
  ctx.font = font(s, size)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  const lines = wrap(ctx, text, maxW)
  const lineH = size * 1.18
  const blockH = lines.length * lineH
  const widest = Math.max(...lines.map((l) => ctx.measureText(l).width))
  const scale = 0.82 + 0.18 * clamp(pop, 0, 1)
  ctx.translate(cx, cy)
  ctx.scale(scale, scale)
  if (s.box !== 'none' || boxColor) {
    const padX = size * 0.5
    const padY = size * 0.32
    ctx.fillStyle = boxColor ?? (s.box === 'paper' ? '#fffdf5' : s.stroke)
    ctx.globalAlpha = s.box === 'paper' || boxColor ? 1 : 0.92
    roundRect(ctx, -widest / 2 - padX, -blockH / 2 - padY, widest + padX * 2, blockH + padY * 2, s.box === 'paper' ? size * 0.12 : size * 0.6)
    ctx.fill()
    ctx.globalAlpha = 1
    if (s.box === 'paper') {
      ctx.lineWidth = Math.max(2, size * 0.06)
      ctx.strokeStyle = s.fill
      ctx.stroke()
    }
  }
  let y = -blockH / 2 + lineH / 2
  for (const l of lines) {
    if (s.box === 'none' && !boxColor) {
      ctx.lineWidth = Math.max(4, size * 0.16)
      ctx.strokeStyle = s.stroke
      ctx.strokeText(l, 0, y)
    }
    ctx.fillStyle = boxColor ? '#ffffff' : s.fill
    ctx.fillText(l, 0, y)
    y += lineH
  }
  ctx.restore()
}

/** The words of the current subtitle group, with the word being spoken highlighted. */
function drawSubtitle(ctx: CanvasRenderingContext2D, words: WordCue[], t: number, W: number, H: number, s: CaptionStyle) {
  let i = words.findIndex((w) => t >= w.start && t < w.end)
  if (i < 0) {
    // Between words: keep the last group up briefly, then clear.
    const last = words.reduce((k, w, j) => (w.end <= t ? j : k), -1)
    if (last < 0 || t - words[last].end > 0.6) return
    i = last
  }
  const g = words[i].group
  const group = words.filter((w) => w.group === g)
  const size = W * 0.074
  ctx.save()
  ctx.font = font(s, size)
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  const label = (w: WordCue) => (s.uppercase ? w.text.toUpperCase() : w.text)
  const space = ctx.measureText(' ').width
  // Lay the group out on as many lines as needed.
  const maxW = W * 0.86
  const lines: WordCue[][] = [[]]
  let lineW = 0
  for (const w of group) {
    const ww = ctx.measureText(label(w)).width
    if (lineW && lineW + space + ww > maxW) {
      lines.push([])
      lineW = 0
    }
    lines[lines.length - 1].push(w)
    lineW += (lineW ? space : 0) + ww
  }
  const lineH = size * 1.2
  let y = H * 0.66 - ((lines.length - 1) * lineH) / 2
  for (const line of lines) {
    const width = line.reduce((a, w, k) => a + ctx.measureText(label(w)).width + (k ? space : 0), 0)
    let x = W / 2 - width / 2
    for (const w of line) {
      const ww = ctx.measureText(label(w)).width
      const now = w === words[i] && t < w.end
      ctx.save()
      ctx.translate(x + ww / 2, y)
      if (now) ctx.scale(1.08, 1.08)
      ctx.textAlign = 'center'
      ctx.lineWidth = Math.max(5, size * 0.18)
      ctx.strokeStyle = '#111111'
      ctx.strokeText(label(w), 0, 0)
      ctx.fillStyle = now ? s.accent : '#ffffff'
      ctx.fillText(label(w), 0, 0)
      ctx.restore()
      x += ww + space
    }
    y += lineH
  }
  ctx.restore()
}

/** Draw one composited frame: the video (cover-fit), then the title, caption and subtitles for time `t`. */
export function drawComposite(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource | null,
  srcW: number,
  srcH: number,
  t: number,
  o: Overlay,
) {
  const { width: W, height: H } = ctx.canvas
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, W, H)
  if (source && srcW && srcH) {
    const k = Math.max(W / srcW, H / srcH)
    ctx.drawImage(source, (W - srcW * k) / 2, (H - srcH * k) / 2, srcW * k, srcH * k)
  }
  const subtitles = Boolean(o.words?.length)
  const titleUp = Boolean(o.hook?.text && t < o.hook.until)
  if (titleUp) drawText(ctx, o.hook!.text, W / 2, H * 0.17, W * 0.072, W * 0.84, o.style, t / 0.18, o.style.accent)
  const cue = o.captions.find((c) => t >= c.start && t < c.end)
  if (cue?.text) {
    // With subtitles at the lower-middle, the scene's caption moves up, below the title card.
    drawText(ctx, cue.text, W / 2, H * (subtitles ? (titleUp ? 0.31 : 0.24) : 0.66), W * 0.068, W * 0.84, o.style, (t - cue.start) / 0.14)
  }
  // Lower-middle: clear of the platforms' own buttons and captions at the bottom.
  if (subtitles) drawSubtitle(ctx, o.words!, t, W, H, o.style)
}

/** A small JPEG poster of whatever is on the canvas right now. */
export function makeThumb(canvas: HTMLCanvasElement, width = 180): string | undefined {
  try {
    const t = document.createElement('canvas')
    t.width = width
    t.height = Math.round((canvas.height / canvas.width) * width)
    t.getContext('2d')?.drawImage(canvas, 0, 0, t.width, t.height)
    return t.toDataURL('image/jpeg', 0.7)
  } catch {
    return undefined // tainted canvas
  }
}

// ---------------------------------------------------------------- audio
//
// Every element's sound goes through one Web Audio graph: a per-element volume,
// then both the recorder (capture) and the speakers (monitor, mutable without
// touching the recording). Elements are never `muted`: a muted element feeds
// silence into Web Audio too.

interface Graph {
  ctx: AudioContext
  capture: MediaStreamAudioDestinationNode
  monitor: GainNode
}

let graph: Graph | null | undefined
const routed = new WeakMap<HTMLMediaElement, GainNode | null>()
const analysers = new WeakMap<HTMLMediaElement, AnalyserNode>()

function audioGraph(): Graph | null {
  if (graph !== undefined) return graph
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return (graph = null)
  try {
    const ctx = new Ctor()
    const capture = ctx.createMediaStreamDestination()
    capture.channelCount = 2
    const monitor = ctx.createGain()
    monitor.connect(ctx.destination)
    graph = { ctx, capture, monitor }
  } catch {
    graph = null
  }
  return graph
}

/** Send an element's sound into the mix at `volume` (0…1). Call from a tap. */
export function route(el: HTMLMediaElement, volume: number): boolean {
  const g = audioGraph()
  if (!g) return false
  let gain = routed.get(el)
  if (gain === undefined) {
    try {
      const src = g.ctx.createMediaElementSource(el)
      gain = g.ctx.createGain()
      src.connect(gain)
      gain.connect(g.capture)
      gain.connect(g.monitor)
    } catch {
      gain = null
    }
    routed.set(el, gain)
  }
  if (!gain) return false
  el.muted = false
  gain.gain.value = clamp(volume, 0, 2)
  if (g.ctx.state === 'suspended') void g.ctx.resume()
  return true
}

/** Change an element's volume smoothly (used for music ducking and fades). */
function setVolume(el: HTMLMediaElement, volume: number, smooth = 0.08) {
  const g = audioGraph()
  const gain = routed.get(el)
  if (!g || !gain) return
  gain.gain.setTargetAtTime(clamp(volume, 0, 2), g.ctx.currentTime, smooth)
}

/** How loud an element is right now (RMS, 0…1). */
function loudness(el: HTMLMediaElement): number {
  const g = audioGraph()
  const gain = routed.get(el)
  if (!g || !gain) return 0
  let a = analysers.get(el)
  if (!a) {
    a = g.ctx.createAnalyser()
    a.fftSize = 512
    gain.connect(a)
    analysers.set(el, a)
  }
  const buf = new Float32Array(a.fftSize)
  a.getFloatTimeDomainData(buf)
  let sum = 0
  for (const v of buf) sum += v * v
  return Math.sqrt(sum / buf.length)
}

/** Hear the preview or not. Never affects the exported file. */
export function setMonitor(on: boolean) {
  const g = audioGraph()
  if (g) g.monitor.gain.value = on ? 1 : 0
}

function seek(el: HTMLMediaElement, t: number): Promise<void> {
  return new Promise((resolve) => {
    if (Math.abs(el.currentTime - t) < 0.02 && el.readyState >= 2) return resolve()
    const done = () => {
      el.removeEventListener('seeked', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 5000)
    el.addEventListener('seeked', done)
    el.currentTime = t
  })
}

function whenReady(el: HTMLMediaElement): Promise<void> {
  return new Promise((resolve, reject) => {
    if (el.readyState >= 1) return resolve()
    const ok = () => {
      cleanup()
      resolve()
    }
    const bad = () => {
      cleanup()
      reject(new Error('A clip could not be loaded.'))
    }
    const cleanup = () => {
      el.removeEventListener('loadedmetadata', ok)
      el.removeEventListener('error', bad)
      clearTimeout(timer)
    }
    const timer = setTimeout(bad, 20_000)
    el.addEventListener('loadedmetadata', ok)
    el.addEventListener('error', bad)
  })
}

// ---------------------------------------------------------------- recording

export function extForMime(mime: string): string {
  return mime.includes('mp4') ? 'mp4' : 'webm'
}

// MediaRecorder fallback order. MP4 with H.264 video AND AAC audio is the one
// format Instagram, TikTok and YouTube all accept as-is, so ask for it first.
// Safari and every iOS browser record MP4 as H.264 + AAC even when the audio
// codec is not spelled out; elsewhere a bare "video/mp4" can hold Opus or VP9,
// so WebM is the honest fallback there (the backend converts it to MP4).
const MP4_AAC = ['video/mp4;codecs="avc1.42E01E,mp4a.40.2"', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2']
const WEBKIT_MP4 = ['video/mp4;codecs=avc1', 'video/mp4']
const WEBM = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
const isWebKit = () => /AppleWebKit/i.test(navigator.userAgent) && !/Chrome|Chromium|Edg\/|OPR\/|Android/i.test(navigator.userAgent)

export function pickMime(): string {
  if (typeof MediaRecorder === 'undefined') return ''
  for (const c of [...MP4_AAC, ...(isWebKit() ? WEBKIT_MP4 : []), ...WEBM, 'video/mp4']) {
    if (MediaRecorder.isTypeSupported(c)) return c
  }
  return ''
}

/** True when a MediaRecorder recording holds H.264 + AAC in MP4 (accepted everywhere as-is). */
export function isPlatformReady(requested: string, recorded: string): boolean {
  const both = `${requested} ${recorded}`.toLowerCase()
  if (!both.includes('mp4') || /webm|vp0?9|vp0?8|av01|opus|vorbis|flac/.test(both)) return false
  return /mp4a|aac/.test(both) || isWebKit()
}

interface Recorder {
  kind: 'webcodecs' | 'mediarecorder'
  start(): void
  /** Called after every drawn frame. */
  frame(canvas: HTMLCanvasElement): void
  stop(): Promise<{ blob: Blob; mime: string; platformReady: boolean }>
}

type TrackProcessor = { readable: ReadableStream<AudioData> }
type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => TrackProcessor

/** H.264 + AAC straight from WebCodecs into a regular (fast-start) MP4 file. */
async function webCodecsRecorder(canvas: HTMLCanvasElement, audio: MediaStreamTrack | null, sampleRate: number): Promise<Recorder | null> {
  const MSTP = (window as unknown as { MediaStreamTrackProcessor?: TrackProcessorCtor }).MediaStreamTrackProcessor
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null
  if (audio && (typeof AudioEncoder === 'undefined' || !MSTP)) return null
  const { width, height } = canvas
  const bitrate = width * height >= 1920 * 1080 ? 10_000_000 : 6_000_000
  let videoConfig: VideoEncoderConfig | null = null
  for (const codec of ['avc1.640028', 'avc1.4D0028', 'avc1.42E028']) {
    const cfg: VideoEncoderConfig = { codec, width, height, bitrate, framerate: 30, avc: { format: 'avc' } }
    try {
      if ((await VideoEncoder.isConfigSupported(cfg)).supported) {
        videoConfig = cfg
        break
      }
    } catch {
      // try the next profile
    }
  }
  if (!videoConfig) return null
  let audioCodec: 'aac' | 'opus' | null = null
  const audioConfig = (codec: string): AudioEncoderConfig => ({ codec, sampleRate, numberOfChannels: 2, bitrate: 160_000 })
  if (audio) {
    try {
      if ((await AudioEncoder.isConfigSupported(audioConfig('mp4a.40.2'))).supported) audioCodec = 'aac'
    } catch {
      // not available
    }
    // Opus-in-MP4 only on request (used to test this path where AAC is missing).
    let opusOk = false
    try {
      opusOk = localStorage.getItem('clipforge.debug.mp4opus') === '1'
    } catch {
      // ignore
    }
    if (!audioCodec && opusOk) audioCodec = 'opus'
    if (!audioCodec) return null
  }

  const { Muxer, ArrayBufferTarget } = await import('mp4-muxer')
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height, frameRate: 30 },
    ...(audioCodec ? { audio: { codec: audioCodec, numberOfChannels: 2, sampleRate } } : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  })
  let failure: Error | null = null
  const fail = (e: unknown) => {
    failure ??= e instanceof Error ? e : new Error(String(e))
  }
  const venc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: fail })
  venc.configure(videoConfig)
  let aenc: AudioEncoder | null = null
  let reader: ReadableStreamDefaultReader<AudioData> | null = null
  let ownTrack: MediaStreamTrack | null = null
  let recording = false
  let pump: Promise<void> = Promise.resolve()
  if (audio && audioCodec && MSTP) {
    aenc = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: fail })
    aenc.configure(audioConfig(audioCodec === 'aac' ? 'mp4a.40.2' : 'opus'))
    // A clone, so ending this export never ends the shared capture track.
    const own = audio.clone()
    ownTrack = own
    reader = new MSTP({ track: own }).readable.getReader()
    const r = reader
    const e = aenc
    pump = (async () => {
      for (;;) {
        const { value, done } = await r.read().catch(() => ({ value: undefined, done: true }))
        if (done || !value) return
        if (recording && e.state === 'configured') e.encode(value)
        value.close()
      }
    })()
  }

  let t0 = 0
  let frames = 0
  let lastTs = -Infinity
  return {
    kind: 'webcodecs',
    start() {
      t0 = performance.now()
      recording = true
    },
    frame(c) {
      if (!recording || failure) return
      const ts = Math.round((performance.now() - t0) * 1000)
      if (ts - lastTs < 31_000) return // 30 fps
      if (venc.encodeQueueSize > 6) return // the encoder is behind: drop a frame rather than stall
      const f = new VideoFrame(c, { timestamp: ts })
      venc.encode(f, { keyFrame: frames % 60 === 0 })
      f.close()
      frames++
      lastTs = ts
    },
    async stop() {
      recording = false
      await reader?.cancel().catch(() => {})
      await pump
      reader = null
      ownTrack?.stop()
      await venc.flush()
      if (aenc) await aenc.flush()
      venc.close()
      aenc?.close()
      if (failure) throw failure
      if (!frames) throw new Error('Export produced no frames.')
      muxer.finalize()
      const codecs = `avc1${audioCodec === 'aac' ? ',mp4a.40.2' : audioCodec === 'opus' ? ',opus' : ''}`
      return {
        blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }),
        mime: `video/mp4;codecs=${codecs}`,
        platformReady: audioCodec !== 'opus',
      }
    },
  }
}

function mediaRecorderRecorder(canvas: HTMLCanvasElement, audio: MediaStreamTrack | null): Recorder {
  if (typeof MediaRecorder === 'undefined' || !canvas.captureStream) {
    throw new Error('This browser cannot record video. Use a current Chrome, Edge, Safari or Firefox.')
  }
  const stream = canvas.captureStream(30)
  if (audio) stream.addTrack(audio)
  const mime = pickMime()
  let rec: MediaRecorder
  try {
    rec = new MediaRecorder(stream, {
      ...(mime ? { mimeType: mime } : {}),
      videoBitsPerSecond: canvas.width * canvas.height >= 1920 * 1080 ? 10_000_000 : 6_000_000,
      audioBitsPerSecond: 160_000,
    })
  } catch {
    throw new Error('Recording is not supported in this browser.')
  }
  const chunks: BlobPart[] = []
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data)
  }
  const stopped = new Promise<void>((resolve, reject) => {
    rec.onstop = () => resolve()
    rec.onerror = () => reject(new Error('The recorder stopped unexpectedly.'))
  })
  return {
    kind: 'mediarecorder',
    start: () => rec.start(1000),
    frame: () => {},
    async stop() {
      if (rec.state !== 'inactive') rec.stop()
      await stopped
      const type = rec.mimeType || mime || 'video/webm'
      return { blob: new Blob(chunks, { type }), mime: type, platformReady: isPlatformReady(mime, type) }
    },
  }
}

// ---------------------------------------------------------------- the sequence

export interface SequenceClip {
  video: HTMLVideoElement
  inSec: number
  outSec: number
}

export interface Sequence {
  clips: SequenceClip[]
  voiceover?: HTMLAudioElement | null
  /** Background music: looped, lowered while the voiceover speaks, faded out at the end. */
  music?: { el: HTMLAudioElement; volume: number; duck: boolean } | null
  overlay: Overlay
  clipVolume: number
  voiceVolume: number
  /** Keep the last frame on screen until the voiceover finishes. */
  holdForVoiceover: boolean
}

/** Where each clip sits on the final timeline, and the total length. */
export function timeline(seq: Pick<Sequence, 'clips' | 'voiceover' | 'holdForVoiceover'>) {
  let t = 0
  const offsets = seq.clips.map((c) => {
    const at = t
    t += Math.max(0.1, c.outSec - c.inSec)
    return at
  })
  const vo = seq.voiceover && Number.isFinite(seq.voiceover.duration) ? seq.voiceover.duration : 0
  return { offsets, clipsEnd: t, total: seq.holdForVoiceover ? Math.max(t, vo) : t }
}

const mediaOf = (seq: Sequence): HTMLMediaElement[] => [
  ...seq.clips.map((c) => c.video),
  ...(seq.voiceover ? [seq.voiceover] : []),
  ...(seq.music ? [seq.music.el] : []),
]

const volumeOf = (seq: Sequence, el: HTMLMediaElement) =>
  el === seq.voiceover ? seq.voiceVolume : el === seq.music?.el ? seq.music.volume : seq.clipVolume

let priming: Promise<void> = Promise.resolve()

/**
 * Prepare every element for playback. Must be called synchronously inside the
 * tap that starts playback or export: phones only allow sound to start from a
 * tap, and an element started once inside one can be started again later.
 */
export function primeFromTap(seq: Sequence) {
  setMonitor(false)
  const plays = mediaOf(seq).map((el) => {
    route(el, volumeOf(seq, el))
    // play() must be called right here, in the tap; it is paused again once it settles.
    return Promise.resolve(el.play())
      .catch(() => {})
      .then(() => el.pause())
  })
  // Playback waits for this, so a late pause can never land on the real playback.
  priming = Promise.all(plays).then(() => undefined)
}

/** Show the frame at time `t` without playing (for scrubbing). */
export async function drawAt(ctx: CanvasRenderingContext2D, seq: Sequence, t: number) {
  const { offsets } = timeline(seq)
  let i = offsets.findIndex((o, k) => t >= o && t < o + (seq.clips[k].outSec - seq.clips[k].inSec))
  if (i < 0) i = seq.clips.length - 1
  const c = seq.clips[i]
  if (!c) return drawComposite(ctx, null, 0, 0, t, seq.overlay)
  await whenReady(c.video)
  await seek(c.video, clamp(c.inSec + (t - offsets[i]), c.inSec, Math.max(c.inSec, c.outSec - 0.04)))
  drawComposite(ctx, c.video, c.video.videoWidth, c.video.videoHeight, t, seq.overlay)
}

/** A cover image (thumbnail): the frame at `t` with the title large in the middle. */
export async function renderCover(seq: Sequence, t: number, title: string, size: { w: number; h: number }): Promise<Blob> {
  const c = document.createElement('canvas')
  c.width = size.w
  c.height = size.h
  const ctx = c.getContext('2d')!
  await drawAt(ctx, { ...seq, overlay: { captions: [], style: seq.overlay.style } }, t)
  // A soft shade so the title reads on any frame.
  const g = ctx.createLinearGradient(0, size.h * 0.25, 0, size.h * 0.65)
  g.addColorStop(0, 'rgba(0,0,0,0)')
  g.addColorStop(0.5, 'rgba(0,0,0,0.35)')
  g.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, size.w, size.h)
  drawText(ctx, title, size.w / 2, size.h * 0.45, size.w * 0.1, size.w * 0.84, seq.overlay.style, 1, seq.overlay.style.accent)
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not make the image.'))), 'image/png'))
}

export interface ExportResult {
  blob: Blob
  /** Full recorded type including codecs, e.g. video/mp4;codecs=avc1… */
  mime: string
  ext: string
  hasAudio: boolean
  /** MP4 (H.264 + AAC): accepted by every platform without conversion. */
  platformReady: boolean
  /** How it was made: WebCodecs (H.264 + AAC MP4) or MediaRecorder. */
  encoder: 'webcodecs' | 'mediarecorder'
  thumb?: string
  seconds: number
}

/**
 * Play the whole sequence onto the canvas, optionally recording it. Call
 * primeFromTap(seq) in the tap that triggers this. With `record`, resolves to
 * the finished file; without, resolves when playback ends or is stopped.
 */
export async function playSequence(
  canvas: HTMLCanvasElement,
  seq: Sequence,
  opts: { record: boolean; monitor: boolean; onProgress?: (t: number, total: number) => void; signal?: AbortSignal },
): Promise<ExportResult | null> {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas not available.')
  if (!seq.clips.length) throw new Error('Add at least one clip.')

  await Promise.race([priming, new Promise((r) => setTimeout(r, 3000))])
  const media = mediaOf(seq)
  await Promise.all(media.map(whenReady))
  for (const el of media) el.pause()
  await Promise.all(seq.clips.map((c) => seek(c.video, c.inSec)))
  if (seq.voiceover) await seek(seq.voiceover, 0)
  if (seq.music) {
    seq.music.el.loop = true
    await seek(seq.music.el, 0)
  }
  const { offsets, clipsEnd, total } = timeline(seq)

  const g = audioGraph()
  for (const el of media) route(el, volumeOf(seq, el))
  if (seq.music) setVolume(seq.music.el, 0, 0.01)
  setMonitor(opts.monitor)

  drawComposite(ctx, seq.clips[0].video, seq.clips[0].video.videoWidth, seq.clips[0].video.videoHeight, 0, seq.overlay)
  const thumb = makeThumb(canvas)

  let recorder: Recorder | null = null
  if (opts.record) {
    const audioTrack = g ? (g.capture.stream.getAudioTracks()[0] ?? null) : null
    recorder = (await webCodecsRecorder(canvas, audioTrack, g?.ctx.sampleRate ?? 48_000).catch(() => null)) ?? mediaRecorderRecorder(canvas, audioTrack)
  }

  let i = 0
  let raf = 0
  let finished = false
  let cancelled = false
  let started = false
  let holdStart = 0
  let resolveDone: () => void = () => {}
  const done = new Promise<void>((r) => (resolveDone = r))

  const finish = () => {
    if (finished) return
    finished = true
    cancelAnimationFrame(raf)
    clearInterval(watchdog)
    opts.signal?.removeEventListener('abort', onAbort)
    for (const el of media) el.pause()
    resolveDone()
  }
  const onAbort = () => {
    cancelled = true
    finish()
  }
  opts.signal?.addEventListener('abort', onAbort)

  const now = (): number => {
    if (i >= seq.clips.length) {
      // Holding the last frame for the voiceover: its clock drives the timeline.
      const vo = seq.voiceover
      return vo && !vo.paused ? Math.max(clipsEnd, vo.currentTime) : clipsEnd + (performance.now() - holdStart) / 1000
    }
    const c = seq.clips[i]
    return offsets[i] + (c.video.currentTime - c.inSec)
  }

  const advance = () => {
    const vo = seq.voiceover
    // Something else paused playback (a background tab, the OS): carry on.
    if (started && !finished && vo && vo.paused && !vo.ended && vo.currentTime < vo.duration - 0.05) void vo.play().catch(() => {})
    if (started && !finished && seq.music?.el.paused) void seq.music.el.play().catch(() => {})
    const c = seq.clips[i]
    if (!c) return
    if (started && !finished && c.video.paused && !c.video.ended && c.video.currentTime < c.outSec - 0.03) void c.video.play().catch(() => {})
    if (c.video.currentTime >= c.outSec - 0.03 || c.video.ended) {
      c.video.pause()
      i++
      if (i < seq.clips.length) void seq.clips[i].video.play().catch(() => {})
      else holdStart = performance.now()
    }
  }

  const mixMusic = (t: number) => {
    if (!seq.music) return
    const fadeIn = clamp(t / 0.4, 0, 1)
    const fadeOut = clamp((total - t) / 1.5, 0, 1)
    const speaking = seq.music.duck && seq.voiceover && !seq.voiceover.paused && loudness(seq.voiceover) > 0.015
    setVolume(seq.music.el, seq.music.volume * (speaking ? 0.28 : 1) * fadeIn * fadeOut, speaking ? 0.05 : 0.25)
  }

  const paint = () => {
    if (finished) return
    advance()
    const t = now()
    const shown = seq.clips[Math.min(i, seq.clips.length - 1)].video
    drawComposite(ctx, shown, shown.videoWidth, shown.videoHeight, Math.min(t, total), seq.overlay)
    recorder?.frame(canvas)
    mixMusic(t)
    opts.onProgress?.(Math.min(t, total), total)
    if (t >= total - 0.02) finish()
  }
  const loop = () => {
    paint()
    if (!finished) raf = requestAnimationFrame(loop)
  }
  // Timers keep the sequence moving when frames do not (hidden tab, end of a clip).
  const watchdog = setInterval(() => {
    advance()
    if (now() >= total - 0.02) finish()
  }, 100)

  recorder?.start()
  try {
    await seq.clips[0].video.play()
    if (seq.voiceover) await seq.voiceover.play()
    if (seq.music) await seq.music.el.play()
  } catch {
    finish()
    await recorder?.stop().catch(() => {})
    throw new Error('Playback was blocked. Tap the button again.')
  }
  started = true
  loop()
  await done
  setMonitor(true)
  if (seq.music) seq.music.el.loop = false

  if (!recorder) return null
  const out = await recorder.stop()
  if (cancelled) throw new Error('Export cancelled.')
  if (out.blob.size === 0) throw new Error('Export produced no data — a clip may be from a site that blocks this (CORS).')
  return {
    blob: out.blob,
    mime: out.mime,
    ext: extForMime(out.mime),
    hasAudio: Boolean(g),
    platformReady: out.platformReady,
    encoder: recorder.kind,
    thumb,
    seconds: total,
  }
}
