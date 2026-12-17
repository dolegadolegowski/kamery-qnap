import { apiUrl, appConfig } from './config'
import type { Locale } from './i18n'

export interface PlatformContext {
  mode: 'standalone' | 'managed'
  locale?: Locale
  theme?: 'light' | 'dark' | 'system'
  permissions: string[]
  user?: Record<string, unknown>
  configuration?: Record<string, unknown>
  sessionReady: boolean
}

type PlatformListener = (context: PlatformContext) => void

interface PortalEnvelope {
  protocol?: unknown
  serviceId?: unknown
  type?: unknown
  requestId?: unknown
  payload?: unknown
}

interface PortalToken {
  value: string
  expiresAt: string
  audience: string
}

const portalProtocol = 'portal.platform/v1'
const portalSdkVersion = '1.0.0'

let context: PlatformContext = {
  mode: 'standalone',
  permissions: [],
  sessionReady: true,
}
let initialization: Promise<PlatformContext> | null = null
let targetOrigin: string | null = null
let transientServiceToken: string | null = null
const listeners = new Set<PlatformListener>()

function notify() {
  for (const listener of listeners) listener(context)
}

function requestId() {
  return globalThis.crypto?.randomUUID?.()
    ?? `imou-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function exactOrigin(value: string) {
  try {
    return new URL(value, window.location.href).origin
  } catch {
    return null
  }
}

// Portal modes that serve every service from the Portal's own origin through a
// relative `/services/<id>/` frame path. The parent is then same-origin by
// construction, so the frame's origin stays correct even after the Portal's
// LAN address changes.
const sharedOriginModes = new Set(['trusted-lan', 'disabled'])

function resolvePlatformOrigin() {
  const configured = appConfig.platformOrigin ? exactOrigin(appConfig.platformOrigin) : null
  if (appConfig.integrationMode === 'isolated') return configured
  if (sharedOriginModes.has(appConfig.integrationMode)) return window.location.origin
  if (configured) return configured
  if (document.referrer) return exactOrigin(document.referrer)
  return window.location.origin
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function localeFrom(value: unknown): Locale | undefined {
  if (typeof value !== 'string') return undefined
  if (value.toLowerCase().startsWith('en')) return 'en'
  if (value.toLowerCase().startsWith('pl')) return 'pl'
  return undefined
}

function portalTokenFrom(value: unknown): PortalToken | null {
  if (!isRecord(value)) return null
  if (
    typeof value.value !== 'string'
    || value.value.length === 0
    || typeof value.expiresAt !== 'string'
    || value.audience !== appConfig.serviceId
  ) return null
  return {
    value: value.value,
    expiresAt: value.expiresAt,
    audience: value.audience,
  }
}

function updateContext(payload: Record<string, unknown>) {
  const locale = localeFrom(payload.language ?? payload.locale)
  const theme = payload.theme === 'dark' || payload.theme === 'light' || payload.theme === 'system'
    ? payload.theme
    : undefined
  const user = isRecord(payload.user) ? payload.user : context.user
  const userPermissions = user?.permissions
  const permissions = Array.isArray(userPermissions)
    ? userPermissions.filter((item): item is string => typeof item === 'string')
    : Array.isArray(payload.permissions)
      ? payload.permissions.filter((item): item is string => typeof item === 'string')
      : context.permissions
  const rawConfiguration = payload.configuration ?? payload.config
  const configuration = isRecord(rawConfiguration)
    ? rawConfiguration
    : context.configuration

  context = {
    ...context,
    mode: 'managed',
    locale: locale ?? context.locale,
    theme: theme ?? context.theme,
    permissions,
    user,
    configuration,
  }
  if (context.locale) document.documentElement.lang = context.locale
  if (context.theme) document.documentElement.dataset.platformTheme = context.theme
  notify()
}

async function exchangeSession(serviceToken: string) {
  transientServiceToken = serviceToken
  try {
    const response = await fetch(apiUrl('session'), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${transientServiceToken}`,
      },
      credentials: 'include',
    })
    if (!response.ok) throw new Error(`Platform session failed (${response.status})`)
    context = { ...context, mode: 'managed', sessionReady: true }
    notify()
  } finally {
    transientServiceToken = null
  }
}

function isAcceptedMessage(event: MessageEvent<unknown>): event is MessageEvent<PortalEnvelope> {
  if (
    event.source !== window.parent
    || !targetOrigin
    || event.origin !== targetOrigin
    || !isRecord(event.data)
  ) return false
  return event.data.protocol === portalProtocol
    && event.data.serviceId === appConfig.serviceId
    && typeof event.data.type === 'string'
    && event.data.type.startsWith('portal.')
    && typeof event.data.requestId === 'string'
    && 'payload' in event.data
}

export function postToPlatform(
  type: string,
  payload: Record<string, unknown>,
  id = requestId(),
) {
  if (window.parent === window || !targetOrigin) return
  window.parent.postMessage({
    protocol: portalProtocol,
    serviceId: appConfig.serviceId,
    type,
    requestId: id,
    payload,
  }, targetOrigin)
}

export function updatePlatformTitle(title: string) {
  document.title = `${title} · ${appConfig.appName}`
  postToPlatform('service.view-title', { title })
}

export function getPlatformContext() {
  return context
}

export function subscribeToPlatform(listener: PlatformListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function initializePlatform(): Promise<PlatformContext> {
  if (initialization) return initialization

  initialization = new Promise((resolve) => {
    if (window.parent === window && appConfig.platformMode !== 'managed') {
      resolve(context)
      return
    }

    targetOrigin = resolvePlatformOrigin()
    context = { ...context, mode: 'managed', sessionReady: false }
    let resolved = false
    const finish = () => {
      if (resolved) return
      resolved = true
      resolve(context)
    }

    const handleMessage = (event: MessageEvent<unknown>) => {
      if (!isAcceptedMessage(event) || !isRecord(event.data.payload)) return
      const payload = event.data.payload
      const type = event.data.type as string

      if (type === 'portal.context') {
        updateContext(payload)
      } else if (type === 'portal.theme' || type === 'portal.language' || type === 'portal.user') {
        updateContext(payload)
        return
      } else if (type === 'portal.token.error') {
        context = { ...context, sessionReady: false }
        notify()
        finish()
        return
      } else if (type !== 'portal.token' && type !== 'portal.token.refreshed') {
        return
      }

      const token = portalTokenFrom(payload.token)
      if (token) {
        void exchangeSession(token.value).then(finish).catch(() => {
          context = { ...context, sessionReady: false }
          notify()
          finish()
        })
      } else if (type === 'portal.context') {
        finish()
      }
    }

    window.addEventListener('message', handleMessage)
    postToPlatform('service.ready', { sdkVersion: portalSdkVersion })
    window.setTimeout(finish, 5_000)
  })

  return initialization
}
