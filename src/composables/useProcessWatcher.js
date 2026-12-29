import { onBeforeUnmount, ref, watch } from 'vue'
import {
  findAutoCheckCandidates,
  findLoggedSessionCandidates,
  matchRunningGame,
} from '@/lib/processMatch'
import { isDone, nextReset } from '@/lib/reset'

const WATCHER_URL = 'http://127.0.0.1:41937/status'
const WATCHER_GAMES_URL = 'http://127.0.0.1:41937/games'
const ENABLED_STORAGE_KEY = 'gch-watcher-enabled'
const NOTIF_STORAGE_KEY = 'gch-browser-notif-enabled'
const SUPPRESSED_STORAGE_KEY = 'gch-watcher-suppressed'
const DAY_SUPPRESSION_TTL_MS = 96 * 60 * 60 * 1000
const ACTIVE_POLL_MS = 5000
const OFFLINE_BACKOFF_MS = 15_000

function loadSuppressions(nowMs = Date.now()) {
  try {
    const raw = localStorage.getItem(SUPPRESSED_STORAGE_KEY)
    if (!raw) return { resets: {}, days: {} }
    const parsed = JSON.parse(raw)
    const resets = {}
    const days = {}
    for (const [k, v] of Object.entries(parsed?.resets ?? {})) {
      if (typeof v === 'number' && v > nowMs) resets[k] = v
    }
    for (const [k, v] of Object.entries(parsed?.days ?? {})) {
      if (typeof v === 'number' && v > nowMs) days[k] = v
    }
    return { resets, days }
  } catch {
    return { resets: {}, days: {} }
  }
}

function saveSuppressions(state, nowMs = Date.now()) {
  try {
    const resets = {}
    const days = {}
    for (const [k, v] of Object.entries(state.resets)) {
      if (typeof v === 'number' && v > nowMs) resets[k] = v
    }
    for (const [k, v] of Object.entries(state.days)) {
      if (typeof v === 'number' && v > nowMs) days[k] = v
    }
    state.resets = resets
    state.days = days
    localStorage.setItem(SUPPRESSED_STORAGE_KEY, JSON.stringify({ resets, days }))
  } catch {
    // Ignore storage errors
  }
}

function readBool(key) {
  try {
    return localStorage.getItem(key) === 'true'
  } catch {
    return false
  }
}

function writeBool(key, value) {
  try {
    if (value) {
      localStorage.setItem(key, 'true')
    } else {
      localStorage.removeItem(key)
    }
  } catch {
    // Ignore storage errors
  }
}

export function useProcessWatcher({
  games,
  loading,
  now,
  onAutoCheck,
  onBackfillHistory,
  onCheckStart,
  onCheckComplete,
}) {
  const enabled = ref(typeof window !== 'undefined' ? readBool(ENABLED_STORAGE_KEY) : false)
  const browserNotifEnabled = ref(
    typeof window !== 'undefined' ? readBool(NOTIF_STORAGE_KEY) : false,
  )
  const status = ref(enabled.value ? 'offline' : 'off')
  const notifPermission = ref(
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported',
  )
  const pendingMatches = ref([])

  const suppressions =
    typeof window !== 'undefined' ? loadSuppressions() : { resets: {}, days: {} }
  const inFlightIds = new Set()
  let timerId = null
  let disposed = false
  let initialCheckPending = enabled.value
  let lastSyncedGamesSig = ''

  async function syncTrackedGamesToWatcher() {
    const list = (games.value ?? [])
      .filter((g) => g?.name)
      .map((g) => ({ id: g.id ?? '', name: g.name }))
    if (list.length === 0) return
    const sig = JSON.stringify(list)
    if (sig === lastSyncedGamesSig) return
    try {
      const res = await fetch(WATCHER_GAMES_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ games: list }),
      })
      if (res.ok) {
        lastSyncedGamesSig = sig
      }
    } catch {
      // Ignore if watcher is offline or an older build without POST /games
    }
  }

  function suppressForCycle(game, at = now.value) {
    if (!game?.id) return
    const atDate = at instanceof Date ? at : new Date(at ?? Date.now())
    suppressions.resets[game.id] = nextReset(game, atDate).getTime()
    saveSuppressions(suppressions, atDate.getTime())
  }

  function suppressHistoryDay(game, dayKey, at = now.value) {
    if (!game?.id || !dayKey) return
    const nowMs = at instanceof Date ? at.getTime() : Date.now()
    suppressions.days[`${game.id}:${dayKey}`] = nowMs + DAY_SUPPRESSION_TTL_MS
    saveSuppressions(suppressions, nowMs)
  }

  function clearSchedule() {
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  function scheduleNext(delayMs) {
    clearSchedule()
    if (disposed || !enabled.value || typeof window === 'undefined') return
    timerId = setTimeout(pollOnce, delayMs)
  }

  function sendBackgroundNotification(game) {
    if (
      !browserNotifEnabled.value ||
      typeof window === 'undefined' ||
      !('Notification' in window) ||
      document.visibilityState !== 'hidden' ||
      Notification.permission !== 'granted'
    ) {
      return
    }
    try {
      const notif = new Notification(`${game.name} auto-checked`, {
        body: 'Detected game running on PC and marked dailies done.',
        tag: `auto-check-${game.id}`,
      })
      notif.onclick = () => {
        window.focus()
        notif.close()
      }
    } catch {
      // Ignore environments where Notification constructor is restricted
    }
  }

  async function pollOnce() {
    if (!enabled.value || disposed) return
    if (loading?.value) {
      scheduleNext(500)
      return
    }

    const isInitialCheck = initialCheckPending
    if (isInitialCheck) {
      initialCheckPending = false
      onCheckStart?.()
    }

    let nextDelay = OFFLINE_BACKOFF_MS
    let checkedCount = 0
    try {
      const controller = new AbortController()
      const abortTimer = setTimeout(() => controller.abort(), 3000)
      const res = await fetch(WATCHER_URL, {
        cache: 'no-store',
        signal: controller.signal,
      })
      clearTimeout(abortTimer)

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const data = await res.json()
      const entries = Array.isArray(data?.entries) ? data.entries : []
      const recentSessions = Array.isArray(data?.recentSessions) ? data.recentSessions : []

      status.value = 'connected'
      nextDelay = ACTIVE_POLL_MS
      syncTrackedGamesToWatcher()

      const currentTime = now.value ?? new Date()
      const activePending = []
      for (const game of games.value ?? []) {
        if (!game?.id || game.hidden || isDone(game, currentTime)) continue
        const match = matchRunningGame(game, entries)
        if (match) {
          activePending.push({ id: game.id, name: game.name, runningMs: match.runningMs ?? 0 })
        }
      }
      pendingMatches.value = activePending

      const candidates = findAutoCheckCandidates(games.value, entries, {
        now: currentTime,
        suppressedResetByGameId: suppressions.resets,
      })

      for (const { game, entry } of candidates) {
        if (inFlightIds.has(game.id)) continue
        inFlightIds.add(game.id)
        try {
          await onAutoCheck(game, entry)
          checkedCount++
          sendBackgroundNotification(game)
        } finally {
          inFlightIds.delete(game.id)
        }
      }

      const logged = findLoggedSessionCandidates(games.value, recentSessions, {
        now: currentTime,
        suppressedResetByGameId: suppressions.resets,
        suppressedDayKeys: suppressions.days,
      })

      for (const { game, session } of logged.currentCycle) {
        if (inFlightIds.has(game.id)) continue
        inFlightIds.add(game.id)
        try {
          await onAutoCheck(game, { ...session, fromLog: true })
          checkedCount++
          sendBackgroundNotification(game)
        } finally {
          inFlightIds.delete(game.id)
        }
      }

      if (onBackfillHistory) {
        for (const { game, dayKey, session } of logged.pastCycleBackfills) {
          const flightKey = `${game.id}:${dayKey}`
          if (inFlightIds.has(flightKey)) continue
          inFlightIds.add(flightKey)
          try {
            await onBackfillHistory(game, dayKey, session)
            checkedCount++
          } finally {
            inFlightIds.delete(flightKey)
          }
        }
      }
    } catch {
      status.value = enabled.value ? 'offline' : 'off'
      pendingMatches.value = []
      lastSyncedGamesSig = ''
      nextDelay = OFFLINE_BACKOFF_MS
    } finally {
      if (isInitialCheck) {
        onCheckComplete?.({ checkedCount, status: status.value })
      }
      scheduleNext(nextDelay)
    }
  }

  function setEnabled(next) {
    const val = Boolean(next)
    enabled.value = val
    writeBool(ENABLED_STORAGE_KEY, val)
    if (!val) {
      clearSchedule()
      initialCheckPending = false
      status.value = 'off'
      pendingMatches.value = []
    } else {
      initialCheckPending = true
      status.value = 'offline'
      pollOnce()
    }
  }

  async function setBrowserNotifEnabled(next) {
    const val = Boolean(next)
    if (!val) {
      browserNotifEnabled.value = false
      writeBool(NOTIF_STORAGE_KEY, false)
      return
    }
    if (typeof window === 'undefined' || !('Notification' in window)) {
      notifPermission.value = 'unsupported'
      browserNotifEnabled.value = false
      return
    }
    let perm = Notification.permission
    if (perm === 'default') {
      perm = await Notification.requestPermission()
    }
    notifPermission.value = perm
    const granted = perm === 'granted'
    browserNotifEnabled.value = granted
    writeBool(NOTIF_STORAGE_KEY, granted)
  }

  function handleVisibilityChange() {
    if (enabled.value && document.visibilityState === 'visible') {
      pollOnce()
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }

  watch(
    games,
    () => {
      if (enabled.value && status.value === 'connected') {
        syncTrackedGamesToWatcher()
      }
    },
    { deep: false },
  )

  watch(
    enabled,
    (isEnabled) => {
      if (isEnabled) {
        pollOnce()
      } else {
        clearSchedule()
        status.value = 'off'
      }
    },
    { immediate: true },
  )

  onBeforeUnmount(() => {
    disposed = true
    clearSchedule()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  })

  return {
    enabled,
    browserNotifEnabled,
    notifPermission,
    status,
    pendingMatches,
    setEnabled,
    setBrowserNotifEnabled,
    suppressForCycle,
    suppressHistoryDay,
    pollOnce,
  }
}
