import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Camera as CameraIcon, Plus, RefreshCw } from 'lucide-react'
import { useMemo, useState } from 'react'
import { cameraApi } from '../api'
import { appConfig } from '../config'
import { CameraCard } from '../components/CameraCard'
import { CameraDialog } from '../components/CameraDialog'
import { ErrorState, LoadingState } from '../components/QueryState'
import { useI18n } from '../i18n'

export function CamerasPage() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const camerasQuery = useQuery({
    queryKey: ['cameras'],
    queryFn: ({ signal }) => cameraApi.list(signal),
    refetchInterval: appConfig.cameraRefreshIntervalMs,
  })

  const refreshMutation = useMutation({
    mutationFn: (cameraId: string) => cameraApi.refresh(cameraId),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ['cameras'] })
    },
  })

  const cameras = useMemo(() => {
    const items = [...(camerasQuery.data?.items ?? [])]
    // the wall follows the TV layout (cells 1-9 without the wicket button)
    const order = (slot: number | null | undefined) => (typeof slot === 'number' ? slot : 99)
    return items.sort((a, b) => order(a.slot) - order(b.slot))
  }, [camerasQuery.data])
  const selectedCamera = useMemo(
    () => cameras.find((camera) => camera.id === selectedId) ?? null,
    [cameras, selectedId],
  )

  return (
    <div className="cameras-page camera-wall-page">
      <h1 className="visually-hidden">{t('cameras.title')}</h1>
      {cameras.length > 0 ? (
        <button
          className="camera-wall-refresh"
          type="button"
          aria-label={t('cameras.refreshAll')}
          title={t('cameras.refreshAll')}
          disabled={camerasQuery.isFetching}
          onClick={() => void camerasQuery.refetch()}
        >
          <RefreshCw className={camerasQuery.isFetching ? 'spin' : ''} aria-hidden="true" />
        </button>
      ) : null}

      {camerasQuery.isPending ? (
        <div className="camera-wall-state"><LoadingState /></div>
      ) : camerasQuery.isError && !camerasQuery.data ? (
        <div className="camera-wall-state"><ErrorState onRetry={() => void camerasQuery.refetch()} /></div>
      ) : cameras.length === 0 ? (
        <section className="empty-state camera-wall-empty">
          <div className="empty-icon" aria-hidden="true">
            <CameraIcon />
          </div>
          <h2>{t('cameras.emptyTitle')}</h2>
          <p>{t('cameras.emptyBody')}</p>
          <Link className="button button-primary" to="/settings">
            <Plus aria-hidden="true" />
            {t('cameras.openSettings')}
          </Link>
        </section>
      ) : (
        <section className="camera-grid" aria-label={t('cameras.title')}>
          {cameras.map((camera) => (
            <CameraCard
              key={camera.id}
              camera={camera}
              active={selectedId === null}
              refreshing={refreshMutation.isPending && refreshMutation.variables === camera.id}
              onOpen={() => setSelectedId(camera.id)}
              onRefresh={() => refreshMutation.mutate(camera.id)}
            />
          ))}
        </section>
      )}

      <CameraDialog
        camera={selectedCamera}
        refreshing={refreshMutation.isPending && refreshMutation.variables === selectedId}
        onClose={() => setSelectedId(null)}
        onRefresh={() => selectedId ? refreshMutation.mutateAsync(selectedId) : undefined}
      />
    </div>
  )
}
