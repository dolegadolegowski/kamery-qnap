import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { DoorOpen, LayoutGrid, RotateCcw, Save, Trash2, Tv } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { tvApi } from '../api'
import { useI18n } from '../i18n'
import type { Camera, HubStatus } from '../types'

const CENTER = 4

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : null
}

interface PanelProps {
  canManage: boolean
  onNotice: (message: string) => void
}

/** 3×3 editor: one select per camera cell, the center is the wicket button. */
export function TvLayoutPanel({ canManage, onNotice, cameras }: PanelProps & { cameras: Camera[] }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const layoutQuery = useQuery({ queryKey: ['layout'], queryFn: ({ signal }) => tvApi.layout(signal) })
  const [draft, setDraft] = useState<(string | null)[] | null>(null)

  const serverSlots = useMemo(
    () => (layoutQuery.data?.slots ?? []).map((slot) => slot.cameraId),
    [layoutQuery.data],
  )
  useEffect(() => setDraft(null), [layoutQuery.data?.revision])
  const slots = draft ?? serverSlots
  const choices = cameras.filter((camera) => camera.enabled)
  const dirty = draft !== null && draft.some((value, index) => value !== serverSlots[index])

  const saveMutation = useMutation({
    mutationFn: (values: (string | null)[]) => tvApi.saveLayout(values),
    onSuccess: async (layout) => {
      queryClient.setQueryData(['layout'], layout)
      await queryClient.invalidateQueries({ queryKey: ['cameras'] })
      setDraft(null)
      onNotice(t('tv.layoutSaved'))
    },
  })
  const resetMutation = useMutation({
    mutationFn: () => tvApi.resetLayout(),
    onSuccess: async (layout) => {
      queryClient.setQueryData(['layout'], layout)
      await queryClient.invalidateQueries({ queryKey: ['cameras'] })
      setDraft(null)
      onNotice(t('tv.layoutResetDone'))
    },
  })

  const choose = (cell: number, cameraId: string | null) => {
    const next = [...slots]
    const previous = next[cell]
    const other = cameraId === null ? -1 : next.indexOf(cameraId)
    next[cell] = cameraId
    if (other >= 0 && other !== cell) next[other] = previous ?? null // swap
    setDraft(next)
  }

  const pending = saveMutation.isPending || resetMutation.isPending
  return (
    <section className="settings-panel tv-panel" aria-labelledby="tv-layout-title">
      <div className="panel-header">
        <div>
          <h2 id="tv-layout-title"><LayoutGrid aria-hidden="true" /> {t('tv.layoutTitle')}</h2>
          <p>{t('tv.layoutBody')}</p>
        </div>
        <div className="row-actions">
          <button
            className="button button-ghost"
            type="button"
            disabled={!canManage || pending}
            onClick={() => resetMutation.mutate()}
          >
            <RotateCcw aria-hidden="true" />
            {t('tv.layoutReset')}
          </button>
          <button
            className="button button-primary"
            type="button"
            disabled={!canManage || pending || !dirty}
            onClick={() => saveMutation.mutate(slots)}
          >
            <Save aria-hidden="true" />
            {t('tv.layoutSave')}
          </button>
        </div>
      </div>
      {saveMutation.error || resetMutation.error ? (
        <div className="form-alert tv-alert" role="alert">
          {errorMessage(saveMutation.error ?? resetMutation.error)}
        </div>
      ) : null}
      {slots.length === 9 ? (
        <div className="tv-layout-grid">
          {slots.map((cameraId, cell) =>
            cell === CENTER ? (
              <div key={cell} className="tv-layout-cell tv-layout-center" aria-disabled="true">
                <DoorOpen aria-hidden="true" />
                <span>{t('tv.layoutCenter')}</span>
              </div>
            ) : (
              <label key={cell} className="tv-layout-cell">
                <span className="tv-layout-number">{t('tv.layoutSlot', { slot: cell + 1 })}</span>
                <select
                  value={cameraId ?? ''}
                  disabled={!canManage || pending}
                  onChange={(event) => choose(cell, event.target.value || null)}
                >
                  <option value="">{t('tv.layoutEmpty')}</option>
                  {choices.map((camera) => (
                    <option key={camera.id} value={camera.id}>{camera.name}</option>
                  ))}
                </select>
              </label>
            ),
          )}
        </div>
      ) : null}
    </section>
  )
}

function hubText(hub: HubStatus, t: ReturnType<typeof useI18n>['t']) {
  switch (hub.state) {
    case 'paired': return t('tv.hub.paired')
    case 'pairing': return t('tv.hub.pairing', { code: hub.code ?? '' })
    case 'unreachable': return t('tv.hub.unreachable')
    case 'auth-failed': return t('tv.hub.authFailed')
    default: return t('tv.hub.unpaired')
  }
}

/** Paired TVs, pairing requests (approve/reject) and the Domofon link. */
export function TvDevicesPanel({ canManage, onNotice }: PanelProps) {
  const { locale, t } = useI18n()
  const queryClient = useQueryClient()
  const devicesQuery = useQuery({
    queryKey: ['tv-devices'],
    queryFn: ({ signal }) => tvApi.devices(signal),
    refetchInterval: 3_000,
  })
  const hubQuery = useQuery({
    queryKey: ['hub'],
    queryFn: ({ signal }) => tvApi.hub(signal),
    refetchInterval: 5_000,
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['tv-devices'] })
  const approveMutation = useMutation({
    mutationFn: (code: string) => tvApi.approve(code),
    onSuccess: async () => { await refresh(); onNotice(t('tv.approved')) },
  })
  const rejectMutation = useMutation({ mutationFn: (code: string) => tvApi.reject(code), onSuccess: refresh })
  const removeMutation = useMutation({
    mutationFn: (id: string) => tvApi.removeDevice(id),
    onSuccess: async () => { await refresh(); onNotice(t('tv.removed')) },
  })
  const formatTime = (value: string) =>
    new Date(value).toLocaleString(locale === 'en' ? 'en-GB' : 'pl-PL', {
      dateStyle: 'short',
      timeStyle: 'short',
    })

  const devices = devicesQuery.data?.devices ?? []
  const pendingPairs = devicesQuery.data?.pending ?? []
  const hub = hubQuery.data
  const busy = approveMutation.isPending || rejectMutation.isPending || removeMutation.isPending
  const failure = approveMutation.error ?? rejectMutation.error ?? removeMutation.error

  return (
    <section className="settings-panel tv-panel" aria-labelledby="tv-devices-title">
      <div className="panel-header">
        <div>
          <h2 id="tv-devices-title"><Tv aria-hidden="true" /> {t('tv.devicesTitle')}</h2>
          <p>{t('tv.devicesBody')}</p>
        </div>
      </div>
      {failure ? <div className="form-alert tv-alert" role="alert">{errorMessage(failure)}</div> : null}
      {pendingPairs.length > 0 ? (
        <div className="tv-pending">
          <h3>{t('tv.pendingTitle')}</h3>
          <ul className="tv-list">
            {pendingPairs.map((item) => (
              <li key={item.code} className="tv-row tv-row-pending">
                <div>
                  <strong>{item.name}</strong>
                  <span className="tv-code">{t('tv.pendingCode', { code: item.code })}</span>
                </div>
                <div className="row-actions">
                  <button className="button button-ghost" type="button" disabled={!canManage || busy}
                    onClick={() => rejectMutation.mutate(item.code)}>
                    {t('tv.reject')}
                  </button>
                  <button className="button button-primary" type="button" disabled={!canManage || busy}
                    onClick={() => approveMutation.mutate(item.code)}>
                    {t('tv.approve')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {devices.length === 0 ? (
        <p className="tv-empty">{t('tv.devicesNone')}</p>
      ) : (
        <ul className="tv-list">
          {devices.map((device) => (
            <li key={device.id} className="tv-row">
              <div>
                <strong>{device.name}</strong>
                <span>{device.lastSeenAt ? t('tv.lastSeen', { time: formatTime(device.lastSeenAt) }) : t('tv.neverSeen')}</span>
              </div>
              <button
                className="icon-button danger"
                type="button"
                disabled={!canManage || busy}
                aria-label={`${t('app.delete')}: ${device.name}`}
                title={t('app.delete')}
                onClick={() => removeMutation.mutate(device.id)}
              >
                <Trash2 aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {hub ? (
        <div className="tv-hub">
          <h3><DoorOpen aria-hidden="true" /> {t('tv.hubTitle')}</h3>
          <p>{t('tv.hubBody')}</p>
          <p className={`tv-hub-state tv-hub-${hub.state}`}>{hubText(hub, t)}</p>
          <p>{hub.door.available ? t('tv.door.available') : t('tv.door.unavailable')}</p>
          {hub.mosaic?.lastError ? <p className="tv-hub-error">{t('tv.mosaicError', { error: hub.mosaic.lastError })}</p> : null}
        </div>
      ) : null}
    </section>
  )
}
