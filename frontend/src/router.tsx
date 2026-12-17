import {
  Link,
  Outlet,
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouterState,
} from '@tanstack/react-router'
import { Camera, Info, Settings } from 'lucide-react'
import { useEffect } from 'react'
import { appConfig } from './config'
import { useI18n } from './i18n'
import { updatePlatformTitle } from './platform'
import { AboutPage } from './pages/AboutPage'
import { CamerasPage } from './pages/CamerasPage'
import { SettingsPage } from './pages/SettingsPage'

function Navigation() {
  const { t } = useI18n()
  const links = [
    { to: '/', label: t('nav.cameras'), icon: Camera },
    { to: '/settings', label: t('nav.settings'), icon: Settings },
    { to: '/about', label: t('nav.about'), icon: Info },
  ] as const

  return (
    <nav className="main-nav" aria-label={t('nav.main')}>
      {links.map(({ to, label, icon: Icon }) => (
        <Link
          key={to}
          to={to}
          className="nav-link"
          activeProps={{ className: 'nav-link active' }}
          activeOptions={{ exact: to === '/' }}
        >
          <Icon aria-hidden="true" />
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  )
}

function AppShell() {
  const { t } = useI18n()
  const pathname = useRouterState({ select: (state) => state.location.pathname })

  useEffect(() => {
    const title = pathname.startsWith('/settings')
      ? t('nav.settings')
      : pathname.startsWith('/about')
        ? t('nav.about')
        : t('nav.cameras')
    updatePlatformTitle(title)
  }, [pathname, t])

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">{t('app.skip')}</a>
      <header className="app-header">
        <Link className="brand" to="/" aria-label={appConfig.appName}>
          <span className="brand-mark" aria-hidden="true">
            <Camera />
          </span>
          <span>{appConfig.appName}</span>
        </Link>
        <Navigation />
      </header>
      <main id="main-content">
        <Outlet />
      </main>
      <div className="mobile-nav-wrap">
        <Navigation />
      </div>
    </div>
  )
}

function NotFoundPage() {
  const { t } = useI18n()
  return (
    <div className="page not-found">
      <Camera aria-hidden="true" />
      <h1>{t('notFound.title')}</h1>
      <p>{t('notFound.body')}</p>
      <Link className="button button-primary" to="/">{t('notFound.home')}</Link>
    </div>
  )
}

const rootRoute = createRootRoute({
  component: AppShell,
  notFoundComponent: NotFoundPage,
})

const camerasRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: CamerasPage,
})

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: SettingsPage,
})

const aboutRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/about',
  component: AboutPage,
})

const routeTree = rootRoute.addChildren([camerasRoute, settingsRoute, aboutRoute])

export const router = createRouter({
  routeTree,
  history: createHashHistory(),
  defaultPreload: 'intent',
  defaultPreloadStaleTime: 10_000,
  scrollRestoration: true,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
