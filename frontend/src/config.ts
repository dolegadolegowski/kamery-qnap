const runtime = window.__IMOU_VIEWER_CONFIG__ ?? {}

function clampRefreshInterval(value: number | undefined) {
  if (!Number.isFinite(value)) return 10_000
  return Math.min(Math.max(value ?? 10_000, 3_000), 60_000)
}

export const appConfig = {
  apiBasePath: runtime.apiBasePath?.trim() || './api',
  appName: runtime.appName?.trim() || 'Imou Viewer',
  version: runtime.version?.trim() || import.meta.env.VITE_APP_VERSION || '0.5.0',
  locale: runtime.locale === 'en' ? 'en' : 'pl',
  cameraRefreshIntervalMs: clampRefreshInterval(runtime.cameraRefreshIntervalMs),
  platformMode: runtime.platformMode === 'managed' ? 'managed' : 'standalone',
  platformOrigin: runtime.platformOrigin?.trim() || '',
  integrationMode: runtime.integrationMode?.trim().toLowerCase() || '',
  serviceId: runtime.serviceId?.trim() || 'imou-viewer',
} as const

export function apiUrl(path: string) {
  const cleanPath = path.replace(/^\/+/, '')
  const base = appConfig.apiBasePath.endsWith('/')
    ? appConfig.apiBasePath
    : `${appConfig.apiBasePath}/`

  const url = new URL(cleanPath, new URL(base, document.baseURI))
  if (url.origin !== window.location.origin) {
    throw new Error('API base path must use the application origin')
  }
  return url.toString()
}
