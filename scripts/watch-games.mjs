import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { matchRunningGame } from '../src/lib/processMatch.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_PORT = 41937
export const POLL_INTERVAL_MS = 5000
export const DEFAULT_HOLD_MS = 60_000
export const SESSION_RETENTION_MS = 72 * 60 * 60 * 1000

const DEFAULT_TRACKED_GAMES = [
  { id: 'ba', name: 'Blue Archive' },
  { id: 'zzz', name: 'Zenless Zone Zero' },
  { id: 'ak', name: 'Arknights' },
  { id: 'gfl2', name: 'Girls Frontline 2' },
]

export function isTrackedGameEntry(entry, trackedGames = DEFAULT_TRACKED_GAMES) {
  if (!entry) return false
  const list = Array.isArray(trackedGames) && trackedGames.length > 0
    ? trackedGames
    : DEFAULT_TRACKED_GAMES
  return list.some((game) => Boolean(matchRunningGame(game, [entry])))
}

const ALLOWED_ORIGINS = new Set([
  'https://pradipash.github.io',
  'http://localhost:5173',
  'http://localhost:4173',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:4173',
])

const PS_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue'; Get-Process | Where-Object { $_.ProcessName } | Select-Object ProcessName, MainWindowTitle | ConvertTo-Json -Compress"

function entryKey(processName, title) {
  return `${processName.toLowerCase()}::${title.toLowerCase()}`
}

/**
 * Update active process/window tracker map and return entries with continuous `runningMs`.
 */
export function updateTrackedEntries(trackerMap, rawProcesses, nowMs = Date.now()) {
  const seen = new Map()
  for (const item of rawProcesses ?? []) {
    const processName = String(item?.ProcessName ?? item?.process ?? '').trim()
    if (!processName) continue
    const title = String(item?.MainWindowTitle ?? item?.title ?? '').trim()
    const key = entryKey(processName, title)
    if (!seen.has(key)) {
      seen.set(key, { process: processName, title })
    }
  }

  for (const existingKey of trackerMap.keys()) {
    if (!seen.has(existingKey)) {
      trackerMap.delete(existingKey)
    }
  }

  const entries = []
  for (const [key, info] of seen.entries()) {
    let firstSeenAt = trackerMap.get(key)
    if (firstSeenAt === undefined) {
      firstSeenAt = nowMs
      trackerMap.set(key, firstSeenAt)
    }
    entries.push({
      process: info.process,
      title: info.title,
      runningMs: Math.max(0, nowMs - firstSeenAt),
    })
  }

  return entries
}

/**
 * Maintain a rolling log of >= holdMs process sessions with retentionMs TTL.
 */
export function updateSessionLog(
  sessionMap,
  entries,
  nowMs = Date.now(),
  {
    holdMs = DEFAULT_HOLD_MS,
    retentionMs = SESSION_RETENTION_MS,
    trackedGames = DEFAULT_TRACKED_GAMES,
  } = {},
) {
  for (const [key, session] of sessionMap.entries()) {
    if (nowMs - session.lastSeenAt > retentionMs || !isTrackedGameEntry(session, trackedGames)) {
      sessionMap.delete(key)
    }
  }

  for (const entry of entries ?? []) {
    const runningMs = Number(entry?.runningMs ?? 0)
    if (runningMs < holdMs) continue

    const proc = String(entry?.process ?? '').trim()
    const title = String(entry?.title ?? '').trim()
    if (!proc) continue
    if (!isTrackedGameEntry({ process: proc, title, runningMs }, trackedGames)) continue

    const firstSeenAt = Math.max(0, nowMs - runningMs)
    const baseKey = entryKey(proc, title)

    let matchedKey = null
    for (const [key, existing] of sessionMap.entries()) {
      if (!key.startsWith(`${baseKey}::`)) continue
      if (Math.abs(existing.firstSeenAt - firstSeenAt) <= 10_000 || nowMs - existing.lastSeenAt <= 120_000) {
        matchedKey = key
        break
      }
    }

    if (matchedKey) {
      const existing = sessionMap.get(matchedKey)
      existing.lastSeenAt = nowMs
      existing.runningMs = Math.max(existing.runningMs, runningMs)
    } else {
      const sessionKey = `${baseKey}::${firstSeenAt}`
      sessionMap.set(sessionKey, {
        process: proc,
        title,
        firstSeenAt,
        lastSeenAt: nowMs,
        runningMs,
      })
    }
  }

  return Array.from(sessionMap.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt)
}

async function pollWindowsProcesses() {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
    { timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
  )
  const trimmed = stdout.trim()
  if (!trimmed) return []
  const parsed = JSON.parse(trimmed)
  return Array.isArray(parsed) ? parsed : [parsed]
}

function readMockStatus(mockPath) {
  const parsed = JSON.parse(readFileSync(mockPath, 'utf8'))
  const rawEntries = Array.isArray(parsed) ? parsed : (parsed?.entries ?? [])
  const rawSessions = Array.isArray(parsed?.recentSessions) ? parsed.recentSessions : []
  return {
    entries: rawEntries.map((item) => ({
      process: String(item.process ?? item.ProcessName ?? ''),
      title: String(item.title ?? item.MainWindowTitle ?? ''),
      runningMs: Number(item.runningMs ?? 0),
    })),
    recentSessions: rawSessions.map((item) => ({
      process: String(item.process ?? ''),
      title: String(item.title ?? ''),
      firstSeenAt: Number(item.firstSeenAt ?? 0),
      lastSeenAt: Number(item.lastSeenAt ?? 0),
      runningMs: Number(item.runningMs ?? 0),
    })),
  }
}

function parseArgs(argv) {
  const args = { port: DEFAULT_PORT, mock: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') args.port = Number(argv[++i]) || DEFAULT_PORT
    else if (argv[i] === '--mock') args.mock = argv[++i]
  }
  return args
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin
  if (origin) {
    if (!ALLOWED_ORIGINS.has(origin)) {
      return false
    }
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  if (req.headers['access-control-request-private-network'] === 'true' || origin) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  return true
}

function startServer() {
  const args = parseArgs(process.argv.slice(2))
  const trackerMap = new Map()
  const sessionMap = new Map()
  let trackedGames = [...DEFAULT_TRACKED_GAMES]
  let latestEntries = []
  let latestSessions = []

  async function refresh() {
    const nowMs = Date.now()
    if (args.mock) {
      const mock = readMockStatus(args.mock)
      latestEntries = mock.entries
      latestSessions = mock.recentSessions
      return
    }
    try {
      const raw = await pollWindowsProcesses()
      latestEntries = updateTrackedEntries(trackerMap, raw, nowMs)
      latestSessions = updateSessionLog(sessionMap, latestEntries, nowMs, { trackedGames })
    } catch (err) {
      console.error('[watch-games] Failed to poll processes:', err.message)
    }
  }

  refresh()
  const timer = setInterval(refresh, POLL_INTERVAL_MS)

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${args.port}`)
    if (!applyCorsHeaders(req, res)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Origin not allowed' }))
      return
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'POST' && url.pathname === '/games') {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}')
          if (Array.isArray(parsed?.games) && parsed.games.length > 0) {
            trackedGames = parsed.games
              .filter((g) => g && typeof g.name === 'string' && g.name.trim())
              .map((g) => ({ id: String(g.id ?? ''), name: g.name.trim() }))
          }
        } catch {
          // Ignore invalid JSON
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      const status = args.mock
        ? readMockStatus(args.mock)
        : { entries: latestEntries, recentSessions: latestSessions }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      })
      res.end(
        JSON.stringify({
          ok: true,
          now: Date.now(),
          entries: status.entries,
          recentSessions: status.recentSessions,
        }),
      )
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'Not found' }))
  })

  server.listen(args.port, '127.0.0.1', () => {
    const modeLabel = args.mock ? `mock (${args.mock})` : 'Windows process watcher'
    console.log(`[watch-games] Listening on http://127.0.0.1:${args.port}/status [${modeLabel}]`)
  })

  const shutdown = () => {
    clearInterval(timer)
    server.close(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer()
}
