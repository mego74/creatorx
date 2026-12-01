// Renders docs/CreatorX-Overview.html to docs/CreatorX-Product-and-Architecture.pdf with a headless Chrome.
//   node docs/render-pdf.mjs            (set CHROME to use another Chromium-based browser)
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const port = 9400 + Math.floor(Math.random() * 400)
const profile = mkdtempSync(join(tmpdir(), 'creatorx-pdf-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = spawn(
  chrome,
  ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--allow-file-access-from-files', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank'],
  { stdio: 'ignore' },
)
const giveUp = setTimeout(() => {
  console.error('Timed out.')
  browser.kill('SIGKILL')
  process.exit(1)
}, 60_000)

try {
  let page
  for (let i = 0; i < 100 && !page; i++) {
    await sleep(150)
    try {
      page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page')
    } catch {
      /* not listening yet */
    }
  }
  if (!page) throw new Error('The browser did not start.')

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  let seq = 0
  const waiting = new Map()
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data)
    if (msg.id && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg)
      waiting.delete(msg.id)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      waiting.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)))
      ws.send(JSON.stringify({ id, method, params }))
    })

  await send('Page.enable')
  await send('Page.navigate', { url: pathToFileURL(join(here, 'CreatorX-Overview.html')).href })
  for (let i = 0; i < 150; i++) {
    const ready = await send('Runtime.evaluate', {
      expression: `document.readyState === 'complete' && document.fonts.status === 'loaded' && [...document.images].every((i) => i.complete && i.naturalWidth > 0)`,
      returnByValue: true,
    })
    if (ready.result.value === true) break
    await sleep(100)
  }
  const pages = await send('Runtime.evaluate', { expression: `document.querySelectorAll('.page').length`, returnByValue: true })
  const pdf = await send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false })
  const out = join(here, process.env.OUT ?? 'CreatorX-Product-and-Architecture.pdf')
  writeFileSync(out, Buffer.from(pdf.data, 'base64'))
  console.log(`wrote ${out} (${pages.result.value} pages in the source)`)
  ws.close()
} finally {
  clearTimeout(giveUp)
  browser.kill()
  await sleep(300)
  rmSync(profile, { recursive: true, force: true })
}
