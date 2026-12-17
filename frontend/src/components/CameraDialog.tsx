import { Maximize, RefreshCw } from 'lucide-react'
import { useRef, useState } from 'react'
import { streamUrlFor } from '../api'
import { useI18n } from '../i18n'
import type { Camera } from '../types'
import { HlsPlayer, type PlaybackState } from './HlsPlayer'
import { Modal } from './Modal'
import { StatusBadge } from './StatusBadge'

interface FullscreenVideo extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void
}

interface CameraDialogProps {
  camera: Camera | null
  refreshing: boolean
  onClose: () => void
  onRefresh: () => Promise<unknown> | void
}

export function CameraDialog({
  camera,
  refreshing,
  onClose,
  onRefresh,
}: CameraDialogProps) {
  const { t } = useI18n()
  const playerRef = useRef<HTMLDivElement>(null)
  const [revision, setRevision] = useState(0)
  const [playback, setPlayback] = useState<PlaybackState>('idle')

  if (!camera) return null

  const enterFullscreen = async () => {
    if (playerRef.current?.requestFullscreen) {
      await playerRef.current.requestFullscreen()
      return
    }
    const video = playerRef.current?.querySelector('video') as FullscreenVideo | null
    video?.webkitEnterFullscreen?.()
  }

  const reconnect = async () => {
    setRevision((value) => value + 1)
    await onRefresh()
  }

  const status = !camera.enabled || camera.status === 'disabled'
    ? 'disabled'
    : playback === 'playing'
      ? 'online'
      : camera.status === 'offline' || camera.status === 'unavailable'
        ? camera.status
        : playback === 'error'
          ? 'unavailable'
          : playback === 'connecting'
            ? 'connecting'
            : camera.status

  return (
    <Modal
      open
      title={camera.name}
      description={camera.location || undefined}
      onClose={onClose}
      className="camera-dialog"
    >
      <div className="camera-dialog-player">
        <HlsPlayer
          src={streamUrlFor(camera)}
          enabled={camera.enabled}
          revision={revision}
          controls
          containerRef={playerRef}
          onStateChange={setPlayback}
        />
      </div>
      <div className="camera-dialog-toolbar">
        <StatusBadge status={status} />
        <div className="toolbar-actions">
          <button
            className="button button-secondary"
            type="button"
            disabled={refreshing || !camera.enabled}
            onClick={() => void reconnect()}
          >
            <RefreshCw className={refreshing ? 'spin' : ''} aria-hidden="true" />
            {t('camera.refresh')}
          </button>
          <button
            className="button button-primary"
            type="button"
            onClick={() => void enterFullscreen()}
          >
            <Maximize aria-hidden="true" />
            {t('camera.fullscreen')}
          </button>
        </div>
      </div>
    </Modal>
  )
}
