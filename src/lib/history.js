import { isDone, lastReset } from './reset.js'

const DAY_MS = 86_400_000
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

function formatUtcDateKey(date) {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Return the YYYY-MM-DD server calendar key for the reset cycle active at `date`.
 */
export function cycleKey(game, date = new Date()) {
  const lr = lastReset(game, date)
  const offsetMs = (game?.utcOffsetMin ?? 0) * 60_000
  return formatUtcDateKey(new Date(lr.getTime() + offsetMs))
}

/**
 * Shift a YYYY-MM-DD key by `deltaDays` using pure UTC date math.
 */
export function shiftCycleKey(key, deltaDays) {
  const [y, m, d] = key.split('-').map(Number)
  const ms = Date.UTC(y, m - 1, d) + deltaDays * DAY_MS
  return formatUtcDateKey(new Date(ms))
}

/**
 * Return the set of completed YYYY-MM-DD cycle keys for `game`.
 * Automatically includes the current cycle if `isDone(game, now)` is true.
 */
export function getCompletedDaySet(game, now = new Date()) {
  const set = new Set()
  if (Array.isArray(game?.completedDays)) {
    for (const k of game.completedDays) {
      if (typeof k === 'string' && DATE_KEY_RE.test(k)) {
        set.add(k)
      }
    }
  }
  if (isDone(game, now)) {
    set.add(cycleKey(game, now))
  }
  return set
}

/**
 * Determine the earliest YYYY-MM-DD date from which missed days are counted for `game`.
 */
export function effectiveTrackingSince(game, now = new Date()) {
  const today = cycleKey(game, now)
  const candidates = []
  if (typeof game?.trackingSince === 'string' && DATE_KEY_RE.test(game.trackingSince)) {
    candidates.push(game.trackingSince)
  }
  const completed = getCompletedDaySet(game, now)
  for (const k of completed) {
    candidates.push(k)
  }
  if (candidates.length === 0) return today
  candidates.sort()
  return candidates[0] < today ? candidates[0] : today
}

/**
 * Calculate current and longest consecutive completion streaks for `game`.
 * If today's cycle is not yet done, the active streak counts back from yesterday
 * so it does not drop to 0 before the current cycle expires.
 */
export function calculateStreaks(game, now = new Date()) {
  const completed = getCompletedDaySet(game, now)
  const today = cycleKey(game, now)
  const doneToday = completed.has(today)

  let current = 0
  let cursor = doneToday ? today : shiftCycleKey(today, -1)
  while (completed.has(cursor)) {
    current++
    cursor = shiftCycleKey(cursor, -1)
  }

  let longest = 0
  if (completed.size > 0) {
    const sorted = [...completed].sort()
    let run = 1
    longest = 1
    for (let i = 1; i < sorted.length; i++) {
      if (shiftCycleKey(sorted[i - 1], 1) === sorted[i]) {
        run++
        if (run > longest) longest = run
      } else {
        run = 1
      }
    }
  }

  return { current, longest, doneToday }
}

/**
 * Build a Sun-Sat monthly calendar grid for either a single game (`selectedGameId`)
 * or all visible (non-hidden) games (`selectedGameId === 'all'`).
 */
export function buildMonthGrid(year, monthIndex, games, selectedGameId = 'all', now = new Date()) {
  const visibleGames = (games ?? []).filter((g) => !g.hidden)
  const firstOfMonth = new Date(Date.UTC(year, monthIndex, 1))
  const startDow = firstOfMonth.getUTCDay() // 0 = Sun
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()

  const totalCells = Math.ceil((startDow + daysInMonth) / 7) * 7
  const startDate = new Date(Date.UTC(year, monthIndex, 1 - startDow))

  const singleGame =
    selectedGameId && selectedGameId !== 'all'
      ? (games ?? []).find((g) => g.id === selectedGameId) ?? null
      : null

  if (singleGame) {
    const completed = getCompletedDaySet(singleGame, now)
    const today = cycleKey(singleGame, now)
    const since = effectiveTrackingSince(singleGame, now)
    const cells = []
    let monthDone = 0
    let monthMissed = 0

    for (let i = 0; i < totalCells; i++) {
      const cellDate = new Date(startDate.getTime() + i * DAY_MS)
      const key = formatUtcDateKey(cellDate)
      const inMonth = cellDate.getUTCMonth() === monthIndex
      const isToday = key === today

      let status
      if (key > today) {
        status = 'future'
      } else if (completed.has(key)) {
        status = 'done'
      } else if (isToday) {
        status = 'pending'
      } else if (key < since) {
        status = 'untracked'
      } else {
        status = 'missed'
      }

      if (inMonth) {
        if (status === 'done') monthDone++
        else if (status === 'missed') monthMissed++
      }

      cells.push({
        key,
        dayNum: cellDate.getUTCDate(),
        inMonth,
        isToday,
        status,
        editable: key <= today,
      })
    }

    return {
      mode: 'single',
      game: singleGame,
      cells,
      summary: { done: monthDone, missed: monthMissed },
    }
  }

  // All-games aggregate mode
  const gameMeta = visibleGames.map((g) => ({
    game: g,
    completed: getCompletedDaySet(g, now),
    today: cycleKey(g, now),
    since: effectiveTrackingSince(g, now),
  }))

  const localTodayKey = formatUtcDateKey(
    new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())),
  )

  const cells = []
  let perfectDays = 0
  let totalTicks = 0

  for (let i = 0; i < totalCells; i++) {
    const cellDate = new Date(startDate.getTime() + i * DAY_MS)
    const key = formatUtcDateKey(cellDate)
    const inMonth = cellDate.getUTCMonth() === monthIndex
    const isToday = key === localTodayKey

    let doneCount = 0
    let trackedCount = 0
    let pendingCount = 0
    let anyEditable = false
    const perGame = []

    for (const m of gameMeta) {
      let gStatus
      if (key > m.today) {
        gStatus = 'future'
      } else if (m.completed.has(key)) {
        gStatus = 'done'
        doneCount++
        trackedCount++
        anyEditable = true
      } else if (key === m.today) {
        gStatus = 'pending'
        trackedCount++
        pendingCount++
        anyEditable = true
      } else if (key < m.since) {
        gStatus = 'untracked'
        anyEditable = true
      } else {
        gStatus = 'missed'
        trackedCount++
        anyEditable = true
      }

      perGame.push({
        id: m.game.id,
        name: m.game.name,
        status: gStatus,
        editable: key <= m.today,
      })
    }

    let status
    if (visibleGames.length === 0) {
      status = 'untracked'
    } else if (key > localTodayKey && trackedCount === 0) {
      status = 'future'
    } else if (trackedCount === 0) {
      status = 'untracked'
    } else if (doneCount === trackedCount) {
      status = 'all-done'
    } else if (doneCount > 0) {
      status = 'partial'
    } else if (pendingCount === trackedCount) {
      status = 'pending'
    } else {
      status = 'missed'
    }

    if (inMonth) {
      totalTicks += doneCount
      if (status === 'all-done') perfectDays++
    }

    cells.push({
      key,
      dayNum: cellDate.getUTCDate(),
      inMonth,
      isToday,
      status,
      doneCount,
      trackedCount,
      editable: anyEditable,
      perGame,
    })
  }

  return {
    mode: 'all',
    game: null,
    cells,
    summary: {
      perfectDays,
      totalTicks,
      trackedGames: visibleGames.length,
    },
  }
}
