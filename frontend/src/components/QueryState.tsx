import { AlertTriangle, LoaderCircle } from 'lucide-react'
import { useI18n } from '../i18n'

export function LoadingState() {
  const { t } = useI18n()
  return (
    <div className="center-state" role="status">
      <LoaderCircle className="spin" aria-hidden="true" />
      <p>{t('app.loading')}</p>
    </div>
  )
}

export function ErrorState({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n()
  return (
    <div className="center-state error-state" role="alert">
      <AlertTriangle aria-hidden="true" />
      <h2>{t('app.errorTitle')}</h2>
      <p>{t('app.offlineError')}</p>
      <button className="button button-secondary" type="button" onClick={onRetry}>
        {t('app.retry')}
      </button>
    </div>
  )
}
