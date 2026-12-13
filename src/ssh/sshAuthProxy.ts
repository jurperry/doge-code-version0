import { acceptsImages } from '../utils/model/catalogOptions.js'
import { catalogConnectionForRequest } from '../utils/model/modelCatalog.js'
import { isTextOnlyModel } from '../utils/model/inputModality.js'
import { createServer, type Server } from 'http'
import { randomUUID } from 'crypto'
import { Readable } from 'stream'
import { getModelConnection, getModelEnvironment } from '../utils/model/runtimeModelContext.js'
import { getProxyFetchOptions } from '../utils/proxy.js'

export type SSHAuthProxy = {
  port: number
  token: string
  stop: () => void
}

function upstreamUrl(pathname: string, query: string): string {
  const base = getModelConnection().baseURL
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${pathname.startsWith('/') ? pathname : `/${pathname}`}`
  const search = new URLSearchParams(query)
  const requestKeys = new Set(search.keys())
  for (const [key, value] of url.searchParams) if (!requestKeys.has(key)) search.append(key, value)
  url.search = search.toString()
  return url.toString()
}

function upstreamHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (['host', 'content-length', 'connection', 'authorization', 'x-api-key', 'x-doge-ssh-proxy'].includes(lower)) continue
    if (typeof value === 'string') result[key] = value
    else if (Array.isArray(value)) result[key] = value.join(', ')
  }
  const custom = getModelEnvironment().ANTHROPIC_CUSTOM_HEADERS
  for (const line of custom?.split(/\r?\n/) ?? []) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    if (key && !['authorization', 'x-api-key', 'x-doge-ssh-proxy'].includes(key.toLowerCase())) result[key] = line.slice(colon + 1).trim()
  }
  delete result.Authorization
  delete result.authorization
  delete result['x-api-key']
  delete result['X-Api-Key']

  const connection = getModelConnection()
  if (connection.apiKey) {
    if (connection.provider !== 'anthropic' || connection.authTokenType === 'ANTHROPIC_AUTH_TOKEN') result.Authorization = `Bearer ${connection.apiKey}`
    else result['x-api-key'] = connection.apiKey
  }
  return result
}

// Check the actual wire payload locally too: an older remote CLI may ignore
// the model capability snapshot. Traverse message content, including tool results.
function containsMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsMedia)
  if (value === null || typeof value !== 'object') return false
  const part = value as Record<string, unknown>
  return ['image', 'image_url', 'input_image', 'document', 'file', 'input_file'].includes(String(part.type)) ||
    containsMedia(part.content) || containsMedia(part.output)
}

export async function startSSHAuthProxy(): Promise<SSHAuthProxy> {
  const token = randomUUID()
  const sockets = new Set<import('net').Socket>()
  const server: Server = createServer(async (req, res) => {
    if (req.headers['x-doge-ssh-proxy'] !== token) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('SSH auth proxy: invalid tunnel token')
      return
    }
    const abort = new AbortController()
    req.once('aborted', () => abort.abort())
    res.once('close', () => abort.abort())
    try {
      const url = new URL(req.url ?? '/', 'http://doge-ssh.local')
      let body: BodyInit | undefined = req.method === 'GET' || req.method === 'HEAD' ? undefined : req as unknown as BodyInit
      const models = catalogConnectionForRequest(getModelEnvironment())?.connection.models
      if (body && models?.some(model => !acceptsImages(model))) {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 128 * 1024 * 1024) { res.writeHead(413); res.end(); return }
          chunks.push(chunk)
        }
        const raw = Buffer.concat(chunks)
        let payload: Record<string, unknown> | undefined
        try {
          const parsed = JSON.parse(raw.toString('utf8'))
          if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>
        } catch {
          // Non-JSON body: forward as-is
        }
        if (payload && isTextOnlyModel(String(payload.model ?? 'default')) && containsMedia(payload.messages ?? payload.input)) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: '当前模型未启用图片输入，请移除图文附件或切换模型' } }))
          return
        }
        body = raw
      }
      const response = await fetch(upstreamUrl(url.pathname, url.search), {
        method: req.method,
        headers: upstreamHeaders(req.headers),
        ...(body && { body, duplex: 'half' }),
        signal: abort.signal,
        ...getProxyFetchOptions(),
      } as RequestInit)
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) headers[key] = value
      })
      res.writeHead(response.status, headers)
      if (!response.body) {
        res.end()
        return
      }
      const stream = Readable.fromWeb(response.body as import('stream/web').ReadableStream<Uint8Array>)
      stream.on('error', () => res.destroy())
      stream.pipe(res)
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`SSH auth proxy: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('无法分配本地 SSH 认证代理端口')
  }
  let stopped = false
  return {
    port: address.port,
    token,
    stop: () => {
      if (stopped) return
      stopped = true
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}
