import { Expand, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { streamUrlFor } from '../api'
import { useI18n } from '../i18n'
import type { Camera, CameraStatus } from '../types'
import { HlsPlayer, type PlaybackState } from './HlsPlayer'
import { StatusBadge } from './StatusBadge'

interface CameraCardProps {
  camera: Camera
  active: boolean
  refreshing: boolean
  onOpen: () => void
  onRefresh: () => void
}

function displayStatus(camera: Camera, playback: PlaybackState, streamActive: boolean): CameraStatus {
  if (!camera.enabled || camera.status === 'disabled') return 'disabled'
  if (!streamActive) return camera.status
  if (playback === 'playing') return 'online'
  if (camera.status === 'offline' || camera.status === 'unavailable') return camera.status
  if (playback === 'error') return 'unavailable'
  if (playback === 'connecting') return 'connecting'
  return camera.status
}

export function CameraCard({
  camera,
  active,
  refreshing,
  onOpen,
  onRefresh,
}: CameraCardProps) {
  const { t } = useI18n()
  const [playback, setPlayback] = useState<PlaybackState>('idle')
  const [revision, setRevision] = useState(0)
  const [nearViewport, setNearViewport] = useState(true)
  const cardRef = useRef<HTMLElement>(null)
  const canPlay = camera.enabled && active && nearViewport
  const status = displayStatus(camera, playback, canPlay)

  useEffect(() => {
    const element = cardRef.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      setNearViewport(true)
      return
    }

    const observer = new IntersectionObserver(
      ([entry]) => setNearViewport(Boolean(entry?.isIntersecting)),
      { rootMargin: '100% 0px', threshold: 0.01 },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return (
    <article ref={cardRef} className={`camera-card camera-card-${status}`}>
      <div className="camera-media">
        <HlsPlayer
          src={streamUrlFor(camera)}
          enabled={canPlay}
          revision={revision}
          onStateChange={setPlayback}
        />
        <div className="camera-status-overlay">
          <StatusBadge status={status} />
        </div>
        <div className="camera-title-overlay">
          <h2>{camera.name}</h2>
          {camera.location ? <p>{camera.location}</p> : null}
        </div>
        <button
          type="button"
          className="camera-open-hit-area"
          aria-label={`${t('camera.open')}: ${camera.name}`}
          onClick={onOpen}
        >
          <Expand aria-hidden="true" />
        </button>
        <button
          className="camera-tile-refresh"
          type="button"
          aria-label={`${t('camera.refresh')}: ${camera.name}`}
          title={t('camera.refresh')}
          disabled={refreshing || !camera.enabled}
          onClick={() => {
            setRevision((value) => value + 1)
            onRefresh()
          }}
        >
          <RefreshCw className={refreshing ? 'spin' : ''} aria-hidden="true" />
        </button>
      </div>
    </article>
  )
}
