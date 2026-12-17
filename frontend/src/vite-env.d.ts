/// <reference types="vite/client" />

interface ImouViewerRuntimeConfig {
  apiBasePath?: string
  appName?: string
  version?: string
  locale?: 'pl' | 'en'
  cameraRefreshIntervalMs?: number
  platformMode?: 'standalone' | 'managed'
  platformOrigin?: string
  integrationMode?: string
  serviceId?: string
}

interface Window {
  __IMOU_VIEWER_CONFIG__?: ImouViewerRuntimeConfig
}
