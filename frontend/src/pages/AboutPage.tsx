import { useQuery } from '@tanstack/react-query'
import { MonitorSmartphone, RefreshCw, ShieldCheck, Wifi } from 'lucide-react'
import { updatesApi } from '../api'
import { appConfig } from '../config'
import { useI18n } from '../i18n'
import type { UpdateStatus } from '../types'

function formatTime(value: string | null | undefined, locale: string) {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString(locale)
}

/** State of the QNAP self-updater; shown only where it runs. */
function UpdatesCard({ status }: { status: UpdateStatus }) {
  const { t, locale } = useI18n()
  const checked = formatTime(status.lastCheckAt, locale)
  const updated = formatTime(status.lastUpdateAt, locale)
  const mode = status.autoUpdate
    ? t('about.updatesAuto').replace('{window}', status.window ?? '')
    : t('about.updatesManual')

  return (
    <article className="about-updates" aria-live="polite">
      <RefreshCw aria-hidden="true" />
      <h2>{t('about.updatesTitle')}</h2>
      {status.message ? <p>{status.message}</p> : null}
      <dl>
        {status.current ? (
          <>
            <dt>{t('about.updatesCurrent')}</dt>
            <dd>{status.current}</dd>
          </>
        ) : null}
        {status.latest && status.latest !== status.current ? (
          <>
            <dt>{t('about.updatesLatest')}</dt>
            <dd>{status.latest}</dd>
          </>
        ) : null}
        <dt>{t('about.updatesMode')}</dt>
        <dd>{mode}</dd>
        {checked ? (
          <>
            <dt>{t('about.updatesChecked')}</dt>
            <dd>{checked}</dd>
          </>
        ) : null}
        {updated ? (
          <>
            <dt>{t('about.updatesInstalled')}</dt>
            <dd>{updated}</dd>
          </>
        ) : null}
        {status.signingKeys?.length ? (
          <>
            <dt>{t('about.updatesKeys')}</dt>
            <dd>
              <code>{status.signingKeys.join(', ')}</code>
            </dd>
          </>
        ) : null}
      </dl>
    </article>
  )
}

export function AboutPage() {
  const { t } = useI18n()
  const updatesQuery = useQuery({
    queryKey: ['updates'],
    queryFn: ({ signal }) => updatesApi.status(signal),
    refetchInterval: 60_000,
    retry: false,
  })

  return (
    <div className="page about-page">
      <header className="about-hero">
        <p className="eyebrow">{t('about.eyebrow')}</p>
        <h1>{t('about.title')}</h1>
        <p>{t('about.lead')}</p>
        <span>{t('about.version')} {appConfig.version}</span>
      </header>

      <section className="about-grid">
        <article>
          <ShieldCheck aria-hidden="true" />
          <h2>{t('about.securityTitle')}</h2>
          <p>{t('about.securityBody')}</p>
        </article>
        <article>
          <MonitorSmartphone aria-hidden="true" />
          <h2>{t('about.compatibilityTitle')}</h2>
          <p>{t('about.compatibilityBody')}</p>
        </article>
        <article>
          <Wifi aria-hidden="true" />
          <h2>{t('about.networkTitle')}</h2>
          <p>{t('about.networkBody')}</p>
        </article>
        {updatesQuery.data?.available ? <UpdatesCard status={updatesQuery.data} /> : null}
      </section>
    </div>
  )
}
