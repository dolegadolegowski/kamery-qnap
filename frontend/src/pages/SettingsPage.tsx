import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Edit3, KeyRound, Plus, Server, ShieldCheck, Trash2, Upload, Video } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { cameraApi, getSettingsAccessKey, setSettingsAccessKey } from '../api'
import { CameraForm } from '../components/CameraForm'
import { Modal } from '../components/Modal'
import { ErrorState, LoadingState } from '../components/QueryState'
import { PerformancePanel } from '../components/PerformancePanel'
import { RecorderForm } from '../components/RecorderForm'
import { StatusBadge } from '../components/StatusBadge'
import { TvDevicesPanel, TvLayoutPanel } from '../components/TvPanels'
import { useI18n } from '../i18n'
import { getPlatformContext } from '../platform'
import { appConfig } from '../config'
import type { Camera, CameraInput, DahuaRecorderInput } from '../types'

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : null
}

export function SettingsPage() {
  const { locale, setLocale, t } = useI18n()
  const queryClient = useQueryClient()
  const [cameraFormOpen, setCameraFormOpen] = useState(false)
  const [recorderFormOpen, setRecorderFormOpen] = useState(false)
  const [editingCamera, setEditingCamera] = useState<Camera | null>(null)
  const [deletingCamera, setDeletingCamera] = useState<Camera | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [settingsKey, setSettingsKey] = useState(getSettingsAccessKey)
  const [settingsKeyActive, setSettingsKeyActive] = useState(Boolean(getSettingsAccessKey()))
  const platformContext = getPlatformContext()
  const standalone = platformContext.mode === 'standalone'
  const canManage = standalone
    || platformContext.permissions.includes('*')
    || platformContext.permissions.includes(`${appConfig.serviceId}.manage`)
    || platformContext.permissions.includes(`${appConfig.serviceId}.admin`)

  const camerasQuery = useQuery({
    queryKey: ['cameras'],
    queryFn: ({ signal }) => cameraApi.list(signal),
  })

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 4_000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const finishMutation = async (message: string) => {
    await queryClient.invalidateQueries({ queryKey: ['cameras'] })
    setNotice(message)
  }

  const createMutation = useMutation({
    mutationFn: (input: CameraInput) => cameraApi.create(input),
    onSuccess: async () => {
      setCameraFormOpen(false)
      await finishMutation(t('settings.cameraAdded'))
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ id, input }: { id: string; input: CameraInput }) => cameraApi.update(id, input),
    onSuccess: async () => {
      setCameraFormOpen(false)
      setEditingCamera(null)
      await finishMutation(t('settings.cameraUpdated'))
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => cameraApi.remove(id),
    onSuccess: async () => {
      setDeletingCamera(null)
      await finishMutation(t('settings.cameraDeleted'))
    },
  })

  const recorderMutation = useMutation({
    mutationFn: (input: DahuaRecorderInput) => cameraApi.addDahuaRecorder(input),
    onSuccess: async () => {
      setRecorderFormOpen(false)
      await finishMutation(t('settings.recorderAdded'))
    },
  })

  const backupMutation = useMutation({
    mutationFn: (backup: File) => cameraApi.importDahuaBackup(backup),
    onSuccess: async (result) => {
      await finishMutation(t('settings.backupImported', { count: result.count }))
    },
  })

  const cameras = camerasQuery.data?.items ?? []
  const cameraCountLabel = useMemo(
    () => t(cameras.length === 1 ? 'settings.cameraCount.one' : 'settings.cameraCount.other', { count: cameras.length }),
    [cameras.length, t],
  )

  const openNewCamera = () => {
    createMutation.reset()
    setEditingCamera(null)
    setCameraFormOpen(true)
  }

  const openEditCamera = (camera: Camera) => {
    updateMutation.reset()
    setEditingCamera(camera)
    setCameraFormOpen(true)
  }

  const closeCameraForm = () => {
    if (createMutation.isPending || updateMutation.isPending) return
    setCameraFormOpen(false)
    setEditingCamera(null)
  }

  const saveCamera = (input: CameraInput) => {
    if (editingCamera) {
      return updateMutation.mutateAsync({ id: editingCamera.id, input })
    }
    return createMutation.mutateAsync(input)
  }

  return (
    <div className="page settings-page">
      <header className="page-header settings-header">
        <div>
          <p className="eyebrow">{t('settings.eyebrow')}</p>
          <h1>{t('settings.title')}</h1>
          <p className="page-subtitle">{t('settings.subtitle')}</p>
        </div>
        <div className="header-actions">
          <label
            className={`button button-secondary file-button${!canManage || backupMutation.isPending ? ' file-button-disabled' : ''}`}
            aria-disabled={!canManage || backupMutation.isPending}
          >
            <Upload aria-hidden="true" />
            {backupMutation.isPending ? t('settings.backupImporting') : t('settings.importBackup')}
            <input
              className="file-button-input"
              type="file"
              accept=".backup,application/octet-stream"
              disabled={!canManage || backupMutation.isPending}
              onChange={(event) => {
                const input = event.currentTarget
                const backup = input.files?.[0]
                if (!backup) return
                void backupMutation.mutateAsync(backup).finally(() => {
                  input.value = ''
                })
              }}
            />
          </label>
          <button
            className="button button-secondary"
            type="button"
            disabled={!canManage}
            onClick={() => {
              recorderMutation.reset()
              setRecorderFormOpen(true)
            }}
          >
            <Server aria-hidden="true" />
            {t('settings.addRecorder')}
          </button>
          <button className="button button-primary" type="button" disabled={!canManage} onClick={openNewCamera}>
            <Plus aria-hidden="true" />
            {t('settings.addCamera')}
          </button>
        </div>
      </header>

      {notice ? <div className="notice" role="status">{notice}</div> : null}

      {backupMutation.error ? (
        <div className="form-alert" role="alert">{errorMessage(backupMutation.error)}</div>
      ) : null}

      {!canManage ? <div className="readonly-notice" role="status">{t('settings.readOnly')}</div> : null}

      {standalone ? (
        <form
          className="settings-access-panel"
          onSubmit={(event) => {
            event.preventDefault()
            setSettingsAccessKey(settingsKey)
            setSettingsKeyActive(Boolean(settingsKey.trim()))
            setNotice(settingsKey.trim() ? t('settings.accessSaved') : t('settings.accessCleared'))
          }}
        >
          <div className="settings-access-copy">
            <span className="settings-access-icon" aria-hidden="true">
              <ShieldCheck />
            </span>
            <div>
              <h2>{t('settings.accessTitle')}</h2>
              <p>{t('settings.accessBody')}</p>
            </div>
          </div>
          <div className="settings-access-input">
            <label htmlFor="settings-access-key">{t('settings.accessLabel')}</label>
            <div>
              <input
                id="settings-access-key"
                type="password"
                value={settingsKey}
                onChange={(event) => setSettingsKey(event.target.value)}
                placeholder={t('settings.accessPlaceholder')}
                autoComplete="new-password"
                spellCheck={false}
              />
              <button className="button button-secondary" type="submit">
                {t('settings.accessApply')}
              </button>
              {settingsKeyActive ? (
                <button
                  className="button button-ghost"
                  type="button"
                  onClick={() => {
                    setSettingsKey('')
                    setSettingsAccessKey('')
                    setSettingsKeyActive(false)
                    setNotice(t('settings.accessCleared'))
                  }}
                >
                  {t('settings.accessClear')}
                </button>
              ) : null}
            </div>
          </div>
        </form>
      ) : null}

      <PerformancePanel canManage={canManage} onNotice={setNotice} />
      {cameras.length > 0 ? (
        <TvLayoutPanel canManage={canManage} onNotice={setNotice} cameras={cameras} />
      ) : null}
      <TvDevicesPanel canManage={canManage} onNotice={setNotice} />

      <section className="settings-panel" aria-labelledby="camera-list-title">
        <div className="panel-header">
          <div>
            <h2 id="camera-list-title">{t('settings.cameraList')}</h2>
            <p>{cameraCountLabel}</p>
          </div>
          <div className="language-control">
            <label htmlFor="interface-language">{t('settings.language')}</label>
            <select
              id="interface-language"
              value={locale}
              onChange={(event) => setLocale(event.target.value === 'en' ? 'en' : 'pl')}
            >
              <option value="pl">{t('settings.polish')}</option>
              <option value="en">{t('settings.english')}</option>
            </select>
          </div>
        </div>

        {camerasQuery.isPending ? (
          <LoadingState />
        ) : camerasQuery.isError && !camerasQuery.data ? (
          <ErrorState onRetry={() => void camerasQuery.refetch()} />
        ) : cameras.length === 0 ? (
          <div className="settings-empty">
            <Video aria-hidden="true" />
            <p>{t('settings.noCameras')}</p>
          </div>
        ) : (
          <ul className="camera-settings-list">
            {cameras.map((camera) => (
              <li key={camera.id} className="camera-settings-row">
                <div className="camera-settings-main">
                  <div className="camera-settings-icon" aria-hidden="true">
                    <Video />
                  </div>
                  <div>
                    <div className="settings-name-row">
                      <h3>{camera.name}</h3>
                      <StatusBadge status={camera.enabled ? camera.status : 'disabled'} />
                    </div>
                    <p>
                      {camera.host}:{camera.rtspPort} · {t('form.camera.channel')} {camera.channel} · {camera.streamProfile === 'main' ? t('form.camera.main') : t('form.camera.sub')}
                    </p>
                    <span className="credential-indicator">
                      <KeyRound aria-hidden="true" />
                      {camera.passwordConfigured ? t('form.camera.passwordConfigured') : t('form.camera.password')}
                    </span>
                  </div>
                </div>
                <div className="row-actions">
                  <button
                    className="button button-ghost"
                    type="button"
                    disabled={!canManage}
                    onClick={() => openEditCamera(camera)}
                  >
                    <Edit3 aria-hidden="true" />
                    {t('app.edit')}
                  </button>
                  <button
                    className="icon-button danger"
                    type="button"
                    disabled={!canManage}
                    aria-label={`${t('app.delete')}: ${camera.name}`}
                    title={t('app.delete')}
                    onClick={() => {
                      deleteMutation.reset()
                      setDeletingCamera(camera)
                    }}
                  >
                    <Trash2 aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <CameraForm
        open={cameraFormOpen}
        camera={editingCamera}
        pending={createMutation.isPending || updateMutation.isPending}
        error={errorMessage(editingCamera ? updateMutation.error : createMutation.error)}
        onClose={closeCameraForm}
        onSubmit={saveCamera}
      />

      <RecorderForm
        open={recorderFormOpen}
        pending={recorderMutation.isPending}
        error={errorMessage(recorderMutation.error)}
        onClose={() => {
          if (!recorderMutation.isPending) setRecorderFormOpen(false)
        }}
        onSubmit={(input) => recorderMutation.mutateAsync(input)}
      />

      <Modal
        open={Boolean(deletingCamera)}
        title={t('settings.deleteTitle')}
        description={deletingCamera ? t('settings.deleteBody', { name: deletingCamera.name }) : undefined}
        onClose={() => {
          if (!deleteMutation.isPending) setDeletingCamera(null)
        }}
        className="confirm-modal"
      >
        {deleteMutation.error ? <div className="form-alert" role="alert">{errorMessage(deleteMutation.error)}</div> : null}
        <div className="form-actions">
          <button className="button button-ghost" type="button" onClick={() => setDeletingCamera(null)}>
            {t('app.cancel')}
          </button>
          <button
            className="button button-danger"
            type="button"
            disabled={deleteMutation.isPending}
            onClick={() => deletingCamera && deleteMutation.mutate(deletingCamera.id)}
          >
            <Trash2 aria-hidden="true" />
            {t('settings.deleteConfirm')}
          </button>
        </div>
      </Modal>
    </div>
  )
}
