import type { CameraStatus } from '../types'
import { useI18n } from '../i18n'

export function StatusBadge({ status }: { status: CameraStatus }) {
  const { t } = useI18n()
  const label = t(`status.${status}`)

  return (
    <span className={`status status-${status}`} aria-label={label}>
      <span className="status-dot" aria-hidden="true" />
      {label}
    </span>
  )
}
