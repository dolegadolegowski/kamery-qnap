import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Gauge, Leaf, Zap } from 'lucide-react'
import { performanceApi } from '../api'
import { useI18n } from '../i18n'
import type { PerformanceMode } from '../types'

const OPTIONS = [
  { mode: 'eco', icon: Leaf, title: 'perf.eco', body: 'perf.ecoBody' },
  { mode: 'fast', icon: Zap, title: 'perf.fast', body: 'perf.fastBody' },
] as const

/** ECO / FAST: less CPU, or a TV picture that starts at once. Applies immediately. */
export function PerformancePanel({ canManage, onNotice }: {
  canManage: boolean
  onNotice: (message: string) => void
}) {
  const { locale, t } = useI18n()
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: ['performance'],
    queryFn: ({ signal }) => performanceApi.status(signal),
    refetchInterval: 5_000,
  })
  const mutation = useMutation({
    mutationFn: (mode: PerformanceMode) => performanceApi.choose(mode),
    onMutate: () => queryClient.cancelQueries({ queryKey: ['performance'] }),
    onSuccess: (status) => {
      queryClient.setQueryData(['performance'], status)
      onNotice(t(status.mode === 'fast' ? 'perf.savedFast' : 'perf.savedEco'))
    },
  })
  const status = query.data
  if (!status) return null
  const selected = mutation.isPending ? mutation.variables : status.mode
  const number = (value: number) =>
    value.toLocaleString(locale === 'en' ? 'en-GB' : 'pl-PL', { maximumFractionDigits: 1 })
  const ready = (running: boolean) => t(running ? 'perf.running' : 'perf.stopped')

  return (
    <section className="settings-panel tv-panel" aria-labelledby="perf-title">
      <div className="panel-header">
        <div>
          <h2 id="perf-title"><Gauge aria-hidden="true" /> {t('perf.title')}</h2>
          <p>{t('perf.body')}</p>
        </div>
      </div>
      {mutation.error ? (
        <div className="form-alert tv-alert" role="alert">
          {mutation.error instanceof Error ? mutation.error.message : null}
        </div>
      ) : null}
      <div className="perf-options" role="radiogroup" aria-labelledby="perf-title">
        {OPTIONS.map(({ mode, icon: Icon, title, body }) => (
          <label key={mode} className={`perf-option${selected === mode ? ' perf-option-on' : ''}`}>
            <input
              type="radio"
              name="performance-mode"
              value={mode}
              checked={selected === mode}
              disabled={!canManage || mutation.isPending}
              onChange={() => mutation.mutate(mode)}
            />
            <Icon aria-hidden="true" />
            <span>
              <strong>{t(title)}</strong>
              <span>{t(body)}{mode === 'fast' && status.hubFollows ? ` ${t('perf.fastHub')}` : ''}</span>
            </span>
          </label>
        ))}
      </div>
      <dl className="perf-status">
        <div><dt>{t('perf.mosaic')}</dt><dd>{ready(status.mosaicRunning)}</dd></div>
        {status.hubFollows && status.hubMosaic ? (
          <div><dt>{t('perf.hubMosaic')}</dt><dd>{ready(status.hubMosaic.running)}</dd></div>
        ) : null}
        {status.cpu ? (
          <div>
            <dt>{t('perf.cpu')}</dt>
            <dd>{t('perf.cpuValue', { used: number(status.cpu.coresUsed), cores: status.cpu.cores })}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  )
}
