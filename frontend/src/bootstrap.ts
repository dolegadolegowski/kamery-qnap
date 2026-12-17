async function loadRuntimeConfig() {
  await new Promise<void>((resolve) => {
    const script = document.createElement('script')
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timeout)
      resolve()
    }
    script.src = new URL('./runtime-config.js', document.baseURI).toString()
    script.addEventListener('load', finish, { once: true })
    script.addEventListener('error', finish, { once: true })
    const timeout = window.setTimeout(finish, 3_000)
    document.head.append(script)
  })
}

void loadRuntimeConfig().then(() => import('./main'))
