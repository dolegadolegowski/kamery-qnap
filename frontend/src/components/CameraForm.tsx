import { Eye, EyeOff, LockKeyhole } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import type { Camera, CameraInput, StreamProfile } from '../types'
import { Modal } from './Modal'

interface CameraFormProps {
  open: boolean
  camera?: Camera | null
  pending: boolean
  error?: string | null
  onClose: () => void
  onSubmit: (input: CameraInput) => Promise<unknown> | void
}

interface FormErrors {
  name?: string
  host?: string
  rtspPort?: string
  channel?: string
  username?: string
  password?: string
}

export function CameraForm({
  open,
  camera,
  pending,
  error,
  onClose,
  onSubmit,
}: CameraFormProps) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [location, setLocation] = useState('')
  const [host, setHost] = useState('')
  const [rtspPort, setRtspPort] = useState('554')
  const [channel, setChannel] = useState('1')
  const [streamProfile, setStreamProfile] = useState<StreamProfile>('sub')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [showPassword, setShowPassword] = useState(false)
  const [errors, setErrors] = useState<FormErrors>({})

  useEffect(() => {
    if (!open) return
    setName(camera?.name ?? '')
    setLocation(camera?.location ?? '')
    setHost(camera?.host ?? '')
    setRtspPort(String(camera?.rtspPort ?? 554))
    setChannel(String(camera?.channel ?? 1))
    setStreamProfile(camera?.streamProfile ?? 'sub')
    setUsername('')
    setPassword('')
    setEnabled(camera?.enabled ?? true)
    setShowPassword(false)
    setErrors({})
  }, [camera, open])

  const validate = () => {
    const next: FormErrors = {}
    const port = Number(rtspPort)
    const channelNumber = Number(channel)

    if (!name.trim()) next.name = t('form.camera.required')
    if (!host.trim()) next.host = t('form.camera.required')
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      next.rtspPort = t('form.camera.invalidPort')
    }
    if (!Number.isInteger(channelNumber) || channelNumber < 1) {
      next.channel = t('form.camera.invalidChannel')
    }
    if (!camera && !username.trim()) next.username = t('form.camera.required')
    if (!camera && !password) next.password = t('form.camera.required')
    setErrors(next)
    return Object.keys(next).length === 0
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!validate()) return

    const input: CameraInput = {
      name: name.trim(),
      location: location.trim(),
      host: host.trim(),
      rtspPort: Number(rtspPort),
      channel: Number(channel),
      streamProfile,
      enabled,
    }
    if (username.trim()) input.username = username.trim()
    if (password) input.password = password
    void onSubmit(input)
  }

  return (
    <Modal
      open={open}
      title={camera ? t('form.camera.editTitle') : t('form.camera.newTitle')}
      description={t('settings.credentialsSafe')}
      onClose={onClose}
      className="form-modal"
    >
      <form className="form" autoComplete="off" onSubmit={submit} noValidate>
        <div className="form-grid">
          <div className="field field-span-2">
            <label htmlFor="camera-name">{t('form.camera.name')}</label>
            <input
              id="camera-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('form.camera.namePlaceholder')}
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? 'camera-name-error' : undefined}
              autoFocus
            />
            {errors.name ? <span id="camera-name-error" className="field-error">{errors.name}</span> : null}
          </div>

          <div className="field field-span-2">
            <label htmlFor="camera-location">
              {t('form.camera.location')} <small>({t('app.optional')})</small>
            </label>
            <input
              id="camera-location"
              value={location}
              onChange={(event) => setLocation(event.target.value)}
              placeholder={t('form.camera.locationPlaceholder')}
            />
          </div>

          <div className="field field-span-2">
            <label htmlFor="camera-host">{t('form.camera.host')}</label>
            <input
              id="camera-host"
              value={host}
              onChange={(event) => setHost(event.target.value)}
              placeholder={t('form.camera.hostPlaceholder')}
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={Boolean(errors.host)}
              aria-describedby={errors.host ? 'camera-host-error' : undefined}
            />
            {errors.host ? <span id="camera-host-error" className="field-error">{errors.host}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="camera-port">{t('form.camera.port')}</label>
            <input
              id="camera-port"
              type="number"
              min="1"
              max="65535"
              inputMode="numeric"
              value={rtspPort}
              onChange={(event) => setRtspPort(event.target.value)}
              aria-invalid={Boolean(errors.rtspPort)}
              aria-describedby={errors.rtspPort ? 'camera-port-error' : undefined}
            />
            {errors.rtspPort ? <span id="camera-port-error" className="field-error">{errors.rtspPort}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="camera-channel">{t('form.camera.channel')}</label>
            <input
              id="camera-channel"
              type="number"
              min="1"
              inputMode="numeric"
              value={channel}
              onChange={(event) => setChannel(event.target.value)}
              aria-invalid={Boolean(errors.channel)}
              aria-describedby={errors.channel ? 'camera-channel-error' : undefined}
            />
            {errors.channel ? <span id="camera-channel-error" className="field-error">{errors.channel}</span> : null}
          </div>

          <fieldset className="field field-span-2 segmented-field">
            <legend>{t('form.camera.profile')}</legend>
            <label className={streamProfile === 'sub' ? 'selected' : ''}>
              <input
                type="radio"
                name="stream-profile"
                value="sub"
                checked={streamProfile === 'sub'}
                onChange={() => setStreamProfile('sub')}
              />
              {t('form.camera.sub')}
            </label>
            <label className={streamProfile === 'main' ? 'selected' : ''}>
              <input
                type="radio"
                name="stream-profile"
                value="main"
                checked={streamProfile === 'main'}
                onChange={() => setStreamProfile('main')}
              />
              {t('form.camera.main')}
            </label>
          </fieldset>

          <div className="field">
            <label htmlFor="camera-username">{t('form.camera.username')}</label>
            <input
              id="camera-username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              placeholder={camera ? t('form.camera.usernamePlaceholder') : undefined}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={Boolean(errors.username)}
              aria-describedby={errors.username ? 'camera-username-error' : undefined}
            />
            {errors.username ? <span id="camera-username-error" className="field-error">{errors.username}</span> : null}
          </div>

          <div className="field">
            <label htmlFor="camera-password">{t('form.camera.password')}</label>
            <div className="password-input">
              <input
                id="camera-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={camera ? t('form.camera.passwordPlaceholder') : undefined}
                autoComplete="new-password"
                aria-invalid={Boolean(errors.password)}
                aria-describedby={errors.password ? 'camera-password-error' : camera?.passwordConfigured ? 'camera-password-hint' : undefined}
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
            {camera?.passwordConfigured ? (
              <span id="camera-password-hint" className="field-hint secure-hint">
                <LockKeyhole aria-hidden="true" />
                {t('form.camera.passwordConfigured')}
              </span>
            ) : null}
            {errors.password ? <span id="camera-password-error" className="field-error">{errors.password}</span> : null}
          </div>
        </div>

        <label className="switch-row">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span className="switch-control" aria-hidden="true" />
          <span>
            <strong>{t('form.camera.enabled')}</strong>
            <small>{t('form.camera.enabledHint')}</small>
          </span>
        </label>

        {error ? <div className="form-alert" role="alert">{error}</div> : null}

        <div className="form-actions">
          <button className="button button-ghost" type="button" onClick={onClose}>
            {t('app.cancel')}
          </button>
          <button className="button button-primary" type="submit" disabled={pending}>
            {pending ? t('app.saving') : camera ? t('form.camera.submitEdit') : t('form.camera.submitAdd')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
