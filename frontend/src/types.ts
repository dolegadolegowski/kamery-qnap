export type CameraStatus = 'online' | 'offline' | 'connecting' | 'disabled' | 'unavailable'
export type StreamProfile = 'main' | 'sub'

export interface Camera {
  id: string
  name: string
  location?: string | null
  host: string
  rtspPort: number
  channel: number
  streamProfile: StreamProfile
  transport?: 'tcp' | 'udp'
  enabled: boolean
  status: CameraStatus
  statusMessage?: string | null
  lastSeenAt?: string | null
  passwordConfigured: boolean
  streamUrl?: string
  slot?: number | null
}

export interface LayoutSlot {
  slot: number
  cameraId: string | null
  name: string | null
  reserved: boolean
}

export interface TvLayout {
  revision: number
  slots: LayoutSlot[]
}

export interface TvDevice {
  id: string
  name: string
  createdAt: string
  lastSeenAt: string | null
}

export interface TvPendingPair {
  code: string
  name: string
  createdAt: string
  expiresInSec: number
}

export interface TvDevicesResponse {
  devices: TvDevice[]
  pending: TvPendingPair[]
}

export type HubLinkState = 'unpaired' | 'pairing' | 'paired' | 'unreachable' | 'auth-failed'

export interface HubStatus {
  url: string
  state: HubLinkState
  code: string | null
  clientId: string | null
  door: { available: boolean; busy: boolean; reason: string | null }
  mosaic?: { running: boolean; lastError: string | null }
}

export type PerformanceMode = 'eco' | 'fast'

export interface PerformanceStatus {
  mode: PerformanceMode
  source: 'default' | 'user'
  mosaicRunning: boolean
  hubMosaic: { running: boolean; mode: string | null } | null
  hubFollows: boolean
  cpu: { coresUsed: number; cores: number } | null
}

export type UpdatePhase =
  | 'starting'
  | 'up-to-date'
  | 'scheduled'
  | 'available'
  | 'manual'
  | 'pulling'
  | 'backup'
  | 'installing'
  | 'updated'
  | 'rolled-back'
  | 'error'

export interface UpdateStatus {
  available: boolean
  phase?: UpdatePhase | string | null
  message?: string | null
  current?: string | null
  latest?: string | null
  window?: string | null
  autoUpdate?: boolean | null
  lastCheckAt?: string | null
  lastUpdateAt?: string | null
  nextCheckAt?: string | null
  updatedAt?: string | null
  signingKeys?: string[]
}

export interface CameraListResponse {
  items: Camera[]
}

export interface CameraInput {
  name: string
  location?: string
  host: string
  rtspPort: number
  channel: number
  streamProfile: StreamProfile
  enabled: boolean
  username?: string
  password?: string
}

export interface DahuaRecorderInput {
  namePrefix: string
  location?: string
  host: string
  rtspPort: number
  username: string
  password: string
  channelCount: number
  streamProfile: StreamProfile
  replaceAllExisting?: boolean
}

export interface RecorderCreateResponse {
  created: Camera[]
  count: number
}

export interface MutationMessage {
  message?: string
}
