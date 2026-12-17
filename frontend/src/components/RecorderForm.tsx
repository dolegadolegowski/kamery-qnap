import { Eye, EyeOff, ServerCog } from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useState } from 'react'
import { useI18n } from '../i18n'
import type { DahuaRecorderInput, StreamProfile } from '../types'
import { Modal } from './Modal'

interface RecorderFormProps {
  open: boolean
  pending: boolean
  error?: string | null
  onClose: () => void
  onSubmit: (input: DahuaRecorderInput) => Promise<unknown> | void
}

interface RecorderErrors {
  namePrefix?: string
  host?: string
  rtspPort?: string
  username?: string
  password?: string
  channelCount?: string
}

export function RecorderForm({
  open,
  pending,
  error,
  onClose,
  onSubmit,
}: RecorderFormProps) {
  const { t } = useI18n()
  const [namePrefix, setNamePrefix] = useState('Dahua')
  const [location, setLocation] = useState('')
  const [host, setHost] = useState('')
  const [rtspPort, setRtspPort] = useState('554')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [channelCount, setChannelCount] = useState('8')
  const [streamProfile, setStreamProfile] = useState<StreamProfile>('sub')
  const [replaceAllExisting, setReplaceAllExisting] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [errors, setErrors] = useState<RecorderErrors>({})

  useEffect(() => {
    if (!open) return
    setNamePrefix('Dahua')
    setLocation('')
    setHost('')
    setRtspPort('554')
    setUsername('')
    setPassword('')
    setChannelCount('8')
    setStreamProfile('sub')
    setReplaceAllExisting(false)
    setShowPassword(false)
    setErrors({})
  }, [open])

  const numericChannelCount = Number(channelCount)
  const preview = useMemo(() => {
    if (!Number.isInteger(numericChannelCount) || numericChannelCount < 1) return ''
    const visible = Math.min(numericChannelCount, 4)
    const names = Array.from({ length: visible }, (_, index) => `${namePrefix.trim() || 'Dahua'} ${index + 1}`)
    if (numericChannelCount > visible) names.push('…')
    return names.join(', ')
  }, [namePrefix, numericChannelCount])

  const validate = () => {
    const next: RecorderErrors = {}
    const port = Number(rtspPort)
    if (!namePrefix.trim()) next.namePrefix = t('form.camera.required')
    if (!host.trim()) next.host = t('form.camera.required')
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      next.rtspPort = t('form.camera.invalidPort')
    }
    if (!username.trim()) next.username = t('form.camera.required')
    if (!password) next.password = t('form.camera.required')
    if (!Number.isInteger(numericChannelCount) || numericChannelCount < 1 || numericChannelCount > 64) {
      next.channelCount = t('form.recorder.invalidCount')
    }
    setErrors(next)
    return Object.keys(next).length === 0
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!validate()) return
    void onSubmit({
      namePrefix: namePrefix.trim(),
      location: location.trim(),
      host: host.trim(),
      rtspPort: Number(rtspPort),
      username: username.trim(),
      password,
      channelCount: numericChannelCount,
      streamProfile,
      replaceAllExisting,
    })
  }

  return (
    <Modal
      open={open}
      title={t('form.recorder.title')}
      description={t('form.recorder.intro')}
      onClose={onClose}
      className="form-modal"
    >
      <form className="form" autoComplete="off" onSubmit={submit} noValidate>
        <div className="recorder-mark" aria-hidden="true">
          <ServerCog />
        </div>

        <div className="form-grid">
          <div className="field">
            <label htmlFor="recorder-prefix">{t('form.recorder.prefix')}</label>
            <input
              id="recorder-prefix"
              value={namePrefix}
              onChange={(event) => setNamePrefix(event.target.value)}
              placeholder={t('form.recorder.prefixPlaceholder')}
              aria-invalid={Boolean(errors.namePrefix)}
              aria-describedby={errors.namePrefix ? 'recorder-prefix-error' : undefined}
              autoFocus
            />
            {errors.namePrefix ? <span id="recorder-prefix-error" className="field-error">{errors.namePrefix}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="recorder-location">
              {t('form.camera.location')} <small>({t('app.optional')})</small>
            </label>
            <input
              id="recorder-location"
              value={location}
              onChange={(event) => setLocation(event.target.value)}
              placeholder={t('form.camera.locationPlaceholder')}
            />
          </div>

          <div className="field field-span-2">
            <label htmlFor="recorder-host">{t('form.camera.host')}</label>
            <input
              id="recorder-host"
              value={host}
              onChange={(event) => setHost(event.target.value)}
              placeholder={t('form.camera.hostPlaceholder')}
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={Boolean(errors.host)}
              aria-describedby={errors.host ? 'recorder-host-error' : undefined}
            />
            {errors.host ? <span id="recorder-host-error" className="field-error">{errors.host}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="recorder-port">{t('form.camera.port')}</label>
            <input
              id="recorder-port"
              type="number"
              min="1"
              max="65535"
              value={rtspPort}
              onChange={(event) => setRtspPort(event.target.value)}
              inputMode="numeric"
              aria-invalid={Boolean(errors.rtspPort)}
              aria-describedby={errors.rtspPort ? 'recorder-port-error' : undefined}
            />
            {errors.rtspPort ? <span id="recorder-port-error" className="field-error">{errors.rtspPort}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="recorder-channels">{t('form.recorder.channels')}</label>
            <input
              id="recorder-channels"
              type="number"
              min="1"
              max="64"
              value={channelCount}
              onChange={(event) => setChannelCount(event.target.value)}
              inputMode="numeric"
              aria-invalid={Boolean(errors.channelCount)}
              aria-describedby={errors.channelCount ? 'recorder-channels-error' : undefined}
            />
            {errors.channelCount ? <span id="recorder-channels-error" className="field-error">{errors.channelCount}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="recorder-username">{t('form.camera.username')}</label>
            <input
              id="recorder-username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={Boolean(errors.username)}
              aria-describedby={errors.username ? 'recorder-username-error' : undefined}
            />
            {errors.username ? <span id="recorder-username-error" className="field-error">{errors.username}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="recorder-password">{t('form.camera.password')}</label>
            <div className="password-input">
              <input
                id="recorder-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="new-password"
                aria-invalid={Boolean(errors.password)}
                aria-describedby={errors.password ? 'recorder-password-error' : undefined}
              />
              <button
                type="button"
                className="password-toggle"
                aria-label={showPassword ? t('form.camera.passwordHide') : t('form.camera.passwordShow')}
                onClick={() => setShowPassword((visible) => !visible)}
              >
                {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
              </button>
            </div>
            {errors.password ? <span id="recorder-password-error" className="field-error">{errors.password}</span> : null}
          </div>

          <fieldset className="field field-span-2 segmented-field">
            <legend>{t('form.camera.profile')}</legend>
            <label className={streamProfile === 'sub' ? 'selected' : ''}>
              <input type="radio" name="recorder-profile" checked={streamProfile === 'sub'} onChange={() => setStreamProfile('sub')} />
              {t('form.camera.sub')}
            </label>
            <label className={streamProfile === 'main' ? 'selected' : ''}>
              <input type="radio" name="recorder-profile" checked={streamProfile === 'main'} onChange={() => setStreamProfile('main')} />
              {t('form.camera.main')}
            </label>
          </fieldset>

          <label className="switch-row field-span-2">
            <input
              type="checkbox"
              checked={replaceAllExisting}
              onChange={(event) => setReplaceAllExisting(event.target.checked)}
            />
            <span className="switch-control" aria-hidden="true" />
            <span>
              <strong>{t('form.recorder.replaceAll')}</strong>
              <small>{t('form.recorder.replaceAllHint')}</small>
            </span>
          </label>
        </div>

        {preview ? <p className="recorder-preview">{t('form.recorder.preview', { preview })}</p> : null}
        {error ? <div className="form-alert" role="alert">{error}</div> : null}

        <div className="form-actions">
          <button className="button button-ghost" type="button" onClick={onClose}>
            {t('app.cancel')}
          </button>
          <button className="button button-primary" type="submit" disabled={pending}>
            {pending ? t('app.saving') : t('form.recorder.submit', { count: Number.isFinite(numericChannelCount) ? numericChannelCount : 0 })}
          </button>
        </div>
      </form>
    </Modal>
  )
}
