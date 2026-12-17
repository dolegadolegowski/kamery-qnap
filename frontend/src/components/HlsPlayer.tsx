import Hls, { type ErrorData } from 'hls.js'
import { Radio, VideoOff } from 'lucide-react'
import {
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n'

export type PlaybackState = 'idle' | 'connecting' | 'playing' | 'error'

interface HlsPlayerProps {
  src: string
  enabled: boolean
  revision?: number
  controls?: boolean
  containerRef?: RefObject<HTMLDivElement | null>
  onStateChange?: (state: PlaybackState) => void
}

export function HlsPlayer({
  src,
  enabled,
  revision = 0,
  controls = false,
  containerRef,
  onStateChange,
}: HlsPlayerProps) {
  const { t } = useI18n()
  const videoRef = useRef<HTMLVideoElement>(null)
  const internalContainerRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<PlaybackState>(enabled ? 'connecting' : 'idle')

  const streamSource = useMemo(() => {
    const url = new URL(src, document.baseURI)
    url.searchParams.set('_viewer', String(revision))
    return url.toString()
  }, [revision, src])

  useEffect(() => {
    onStateChange?.(state)
  }, [onStateChange, state])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !enabled) {
      setState('idle')
      return
    }

    let hls: Hls | null = null
    let nativeRetryTimer: number | null = null
    let nativeErrorHandler: (() => void) | null = null
    let nativeFailures = 0
    let disposed = false
    setState('connecting')

    const markPlaying = () => !disposed && setState('playing')
    const markError = () => !disposed && setState('error')
    const attemptPlayback = () => {
      nativeFailures = 0
      void video.play().catch(() => {
        // The native controls remain available if a browser blocks autoplay.
      })
    }

    video.addEventListener('playing', markPlaying)
    video.addEventListener('loadedmetadata', attemptPlayback)

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      const loadNativeStream = () => {
        const url = new URL(streamSource)
        url.searchParams.set('_retry', String(nativeFailures))
        video.src = url.toString()
        video.load()
      }
      nativeErrorHandler = () => {
        nativeFailures += 1
        setState(nativeFailures >= 3 ? 'error' : 'connecting')
        if (nativeRetryTimer !== null) window.clearTimeout(nativeRetryTimer)
        const retryDelay = [400, 900, 1_800, 3_000][Math.min(nativeFailures - 1, 3)]
        nativeRetryTimer = window.setTimeout(loadNativeStream, retryDelay)
      }
      video.addEventListener('error', nativeErrorHandler)
      loadNativeStream()
    } else if (Hls.isSupported()) {
      hls = new Hls({
        lowLatencyMode: false,
        liveSyncDurationCount: 1,
        liveMaxLatencyDurationCount: 3,
        maxBufferLength: 8,
        backBufferLength: 4,
        enableWorker: true,
      })
      hls.attachMedia(video)
      hls.on(Hls.Events.MEDIA_ATTACHED, () => hls?.loadSource(streamSource))
      hls.on(Hls.Events.MANIFEST_PARSED, attemptPlayback)
      hls.on(Hls.Events.ERROR, (_event, data: ErrorData) => {
        if (!data.fatal || !hls) return
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          setState('connecting')
          hls.startLoad()
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError()
        } else {
          markError()
          hls.destroy()
          hls = null
        }
      })
    } else {
      markError()
    }

    return () => {
      disposed = true
      video.removeEventListener('playing', markPlaying)
      video.removeEventListener('loadedmetadata', attemptPlayback)
      if (nativeErrorHandler) video.removeEventListener('error', nativeErrorHandler)
      if (nativeRetryTimer !== null) window.clearTimeout(nativeRetryTimer)
      hls?.destroy()
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
  }, [enabled, streamSource])

  const setContainer = (node: HTMLDivElement | null) => {
    internalContainerRef.current = node
    if (containerRef) containerRef.current = node
  }

  return (
    <div ref={setContainer} className="player-frame">
      <video
        ref={videoRef}
        className="video"
        autoPlay
        muted
        playsInline
        preload="auto"
        controls={controls}
        disablePictureInPicture={!controls}
        aria-label={t('camera.live')}
      />

      {state !== 'playing' ? (
        <div className="player-placeholder" aria-live="polite">
          {state === 'error' || state === 'idle' ? (
            <VideoOff aria-hidden="true" />
          ) : (
            <Radio className="pulse" aria-hidden="true" />
          )}
          <span>
            {state === 'error'
              ? t('camera.playbackError')
              : state === 'idle'
                ? t('camera.noSignal')
                : t('camera.waiting')}
          </span>
        </div>
      ) : null}
    </div>
  )
}
