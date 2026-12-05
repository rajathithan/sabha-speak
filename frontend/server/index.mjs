// Serves the built SPA and proxies /api and /ws to the private backend Cloud Run
// service, attaching a Google-signed ID token for the frontend's service account.
import http from 'node:http'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import httpProxy from 'http-proxy'

const PORT = Number(process.env.PORT || 8080)
const BACKEND_URL = process.env.BACKEND_URL
const DIST = path.resolve(process.env.DIST_DIR || new URL('../dist', import.meta.url).pathname)
if (!BACKEND_URL) throw new Error('BACKEND_URL is required')

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json',
}

// ID tokens last 1 hour; refresh a few minutes early. Off Cloud Run (local runs)
// there is no metadata server, so requests go out unauthenticated.
let cached = { token: null, exp: 0 }
async function idToken() {
  if (cached.token && Date.now() < cached.exp) return cached.token
  const url = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=' +
    encodeURIComponent(BACKEND_URL)
  try {
    const res = await fetch(url, { headers: { 'Metadata-Flavor': 'Google' } })
    if (!res.ok) throw new Error(`metadata ${res.status}`)
    cached = { token: await res.text(), exp: Date.now() + 50 * 60 * 1000 }
    return cached.token
  } catch (err) {
    console.warn('No ID token available:', err.message)
    return null
  }
}

const proxy = httpProxy.createProxyServer({ target: BACKEND_URL, changeOrigin: true, ws: true, secure: true })
proxy.on('error', (err, req, res) => {
  console.error('Proxy error', req.url, err.message)
  if (res && typeof res.writeHead === 'function' && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'backend unavailable' }))
  } else if (res?.destroy) res.destroy()
})

async function withAuth(req) {
  const token = await idToken()
  if (token) req.headers.authorization = `Bearer ${token}`
  else delete req.headers.authorization
}

async function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let file = path.join(DIST, path.normalize(urlPath))
  if (!file.startsWith(DIST)) { res.writeHead(403); return res.end() }
  let info = await stat(file).catch(() => null)
  if (info?.isDirectory()) { file = path.join(file, 'index.html'); info = await stat(file).catch(() => null) }
  if (!info) { file = path.join(DIST, 'index.html'); info = await stat(file) } // SPA fallback
  const isAsset = file.includes(`${path.sep}assets${path.sep}`)
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  createReadStream(file).pipe(res)
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/')) {
      await withAuth(req)
      return proxy.web(req, res)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end() }
    await serveStatic(req, res)
  } catch (err) {
    console.error(err)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})

server.on('upgrade', async (req, socket, head) => {
  if (!req.url.startsWith('/ws')) return socket.destroy()
  await withAuth(req)
  proxy.ws(req, socket, head)
})

server.listen(PORT, () => console.log(`Frontend on :${PORT}, proxying to ${BACKEND_URL}`))
