import { apiUrl } from './config'
import type {
  Camera,
  CameraInput,
  CameraListResponse,
  DahuaRecorderInput,
  HubStatus,
  MutationMessage,
  PerformanceMode,
  PerformanceStatus,
  RecorderCreateResponse,
  TvDevicesResponse,
  TvLayout,
  UpdateStatus,
} from './types'

interface ErrorPayload {
  detail?: string
  message?: string
}

const settingsKeyStorageName = 'imou-viewer-settings-key'
let settingsAccessKey: string | null = null

export function getSettingsAccessKey() {
  if (settingsAccessKey !== null) return settingsAccessKey
  try {
    settingsAccessKey = window.sessionStorage.getItem(settingsKeyStorageName) ?? ''
  } catch {
    settingsAccessKey = ''
  }
  return settingsAccessKey
}

export function setSettingsAccessKey(value: string) {
  settingsAccessKey = value.trim()
  try {
    if (settingsAccessKey) {
      window.sessionStorage.setItem(settingsKeyStorageName, settingsAccessKey)
    } else {
      window.sessionStorage.removeItem(settingsKeyStorageName)
    }
  } catch {
    // The key remains available in memory when sessionStorage is restricted.
  }
}

function settingsHeaders() {
  const key = getSettingsAccessKey()
  return key ? { 'X-Settings-Key': key } : undefined
}

export class ApiError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json')
  }

  const response = await fetch(apiUrl(path), {
    ...init,
    credentials: 'include',
    headers,
  })

  if (!response.ok) {
    let payload: ErrorPayload = {}
    try {
      payload = (await response.json()) as ErrorPayload
    } catch {
      // The status text remains a useful fallback for non-JSON proxy errors.
    }
    throw new ApiError(
      payload.detail || payload.message || response.statusText || 'Request failed',
      response.status,
    )
  }

  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

function normalizeList(payload: CameraListResponse | Camera[]): CameraListResponse {
  return Array.isArray(payload) ? { items: payload } : payload
}

export const cameraApi = {
  async list(signal?: AbortSignal) {
    return normalizeList(
      await request<CameraListResponse | Camera[]>('cameras', { signal }),
    )
  },

  create(input: CameraInput) {
    return request<Camera>('cameras', {
      method: 'POST',
      headers: settingsHeaders(),
      body: JSON.stringify(input),
    })
  },

  update(id: string, input: Partial<CameraInput>) {
    return request<Camera>(`cameras/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: settingsHeaders(),
      body: JSON.stringify(input),
    })
  },

  remove(id: string) {
    return request<void>(`cameras/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: settingsHeaders(),
    })
  },

  refresh(id: string) {
    return request<MutationMessage>(`cameras/${encodeURIComponent(id)}/refresh`, {
      method: 'POST',
      headers: settingsHeaders(),
    })
  },

  addDahuaRecorder(input: DahuaRecorderInput) {
    return request<RecorderCreateResponse>('recorders/dahua', {
      method: 'POST',
      headers: settingsHeaders(),
      body: JSON.stringify(input),
    })
  },

  importDahuaBackup(backup: File, replaceMatching = true) {
    const form = new FormData()
    form.append('backup', backup, backup.name)
    form.append('replace_matching', String(replaceMatching))
    return request<RecorderCreateResponse>('import/dahua-backup', {
      method: 'POST',
      headers: settingsHeaders(),
      body: form,
    })
  },
}

export const tvApi = {
  layout(signal?: AbortSignal) {
    return request<TvLayout>('layout', { signal })
  },

  saveLayout(slots: (string | null)[]) {
    return request<TvLayout>('layout', {
      method: 'PUT',
      headers: settingsHeaders(),
      body: JSON.stringify({ slots }),
    })
  },

  resetLayout() {
    return request<TvLayout>('layout', { method: 'DELETE', headers: settingsHeaders() })
  },

  devices(signal?: AbortSignal) {
    return request<TvDevicesResponse>('tv/devices', { signal })
  },

  approve(code: string) {
    return request<{ ok: boolean; deviceId: string }>('tv/pair/approve', {
      method: 'POST',
      headers: settingsHeaders(),
      body: JSON.stringify({ code }),
    })
  },

  reject(code: string) {
    return request<{ ok: boolean }>('tv/pair/reject', {
      method: 'POST',
      headers: settingsHeaders(),
      body: JSON.stringify({ code }),
    })
  },

  removeDevice(id: string) {
    return request<void>(`tv/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: settingsHeaders(),
    })
  },

  hub(signal?: AbortSignal) {
    return request<HubStatus>('hub', { signal })
  },
}

export const performanceApi = {
  status(signal?: AbortSignal) {
    return request<PerformanceStatus>('performance', { signal })
  },

  choose(mode: PerformanceMode) {
    return request<PerformanceStatus>('performance', {
      method: 'PUT',
      headers: settingsHeaders(),
      body: JSON.stringify({ mode }),
    })
  },
}

export const updatesApi = {
  status(signal?: AbortSignal) {
    return request<UpdateStatus>('updates', { signal })
  },
}

export function streamUrlFor(camera: Camera) {
  if (camera.streamUrl) {
    const streamUrl = new URL(camera.streamUrl, document.baseURI)
    if (streamUrl.origin === window.location.origin) return streamUrl.toString()
  }
  return apiUrl(`cameras/${encodeURIComponent(camera.id)}/live/index.m3u8`)
}
