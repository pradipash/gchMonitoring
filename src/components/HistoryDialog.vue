<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { buildMonthGrid, calculateStreaks, cycleKey } from '@/lib/history'

const props = defineProps({
  games: { type: Array, default: () => [] },
  now: { type: Date, required: true },
})

const emit = defineEmits(['toggle-day'])

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const dialogRef = ref(null)
const selectedGameId = ref(null) // null = All games
const viewYear = ref(new Date().getFullYear())
const viewMonth = ref(new Date().getMonth())
const selectedDayKey = ref('')

const visibleGames = computed(() => props.games.filter((g) => !g.hidden))

const selectableGames = computed(() => {
  if (!selectedGameId.value) return visibleGames.value
  const hasSelected = visibleGames.value.some((g) => g.id === selectedGameId.value)
  if (hasSelected) return visibleGames.value
  const extra = props.games.find((g) => g.id === selectedGameId.value)
  return extra ? [...visibleGames.value, extra] : visibleGames.value
})

const selectedGame = computed(() =>
  selectedGameId.value ? props.games.find((g) => g.id === selectedGameId.value) ?? null : null,
)

const isCurrentMonth = computed(
  () => viewYear.value === props.now.getFullYear() && viewMonth.value === props.now.getMonth(),
)

const monthLabel = computed(() => {
  const dt = new Date(Date.UTC(viewYear.value, viewMonth.value, 1))
  return new Intl.DateTimeFormat(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(dt)
})

const grid = computed(() =>
  buildMonthGrid(
    viewYear.value,
    viewMonth.value,
    selectableGames.value,
    selectedGameId.value ?? 'all',
    props.now,
  ),
)

const perGameStats = computed(() => {
  if (!selectedGame.value) return null
  const streaks = calculateStreaks(selectedGame.value, props.now)
  return {
    current: streaks.current,
    longest: streaks.longest,
    monthDone: grid.value.summary.done ?? 0,
    monthMissed: grid.value.summary.missed ?? 0,
  }
})

const allGamesStats = computed(() => ({
  perfectDays: grid.value.summary.perfectDays ?? 0,
  totalTicks: grid.value.summary.totalTicks ?? 0,
  trackedGames: grid.value.summary.trackedGames ?? visibleGames.value.length,
}))

const selectedDayCell = computed(() => {
  if (selectedGameId.value !== null || !selectedDayKey.value) return null
  return grid.value.cells.find((c) => c.inMonth && c.key === selectedDayKey.value) ?? null
})

function formatDayLabel(dayKey) {
  if (!dayKey) return ''
  const [y, m, d] = dayKey.split('-').map(Number)
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)))
}

function cellAriaLabel(cell) {
  const dateText = formatDayLabel(cell.key)
  if (selectedGame.value) {
    if (cell.status === 'done') return `${dateText}, Done — click to mark missed`
    if (cell.status === 'missed') return `${dateText}, Missed — click to mark done`
    if (cell.status === 'pending') return `${dateText}, Pending today — click to mark done`
    if (cell.status === 'untracked') return `${dateText}, Before tracking — click to mark done`
    return `${dateText}, Future`
  }
  if (cell.status === 'future') return `${dateText}, Future`
  return `${dateText}, ${cell.doneCount}/${cell.trackedCount} done — click for details`
}

function prevMonth() {
  if (viewMonth.value === 0) {
    viewYear.value -= 1
    viewMonth.value = 11
  } else {
    viewMonth.value -= 1
  }
  selectedDayKey.value = ''
}

function nextMonth() {
  if (isCurrentMonth.value) return
  if (viewMonth.value === 11) {
    viewYear.value += 1
    viewMonth.value = 0
  } else {
    viewMonth.value += 1
  }
  selectedDayKey.value = ''
}

function handleCellClick(cell) {
  if (!cell.inMonth || !cell.editable) return
  if (selectedGame.value) {
    emit('toggle-day', selectedGame.value, cell.key)
  } else {
    selectedDayKey.value = selectedDayKey.value === cell.key ? '' : cell.key
  }
}

function handleBreakdownToggle(gameId) {
  const game = props.games.find((g) => g.id === gameId)
  if (!game || !selectedDayKey.value) return
  emit('toggle-day', game, selectedDayKey.value)
}

function open(gameId = null) {
  selectedGameId.value = gameId
  viewYear.value = props.now.getFullYear()
  viewMonth.value = props.now.getMonth()
  const firstGame = visibleGames.value[0]
  selectedDayKey.value =
    gameId === null && firstGame ? cycleKey(firstGame, props.now) : ''
  dialogRef.value?.showModal()
}

// Top-layer exit animation fallback for browsers without overlay / discrete display transitions
let supportsDisplayTransition
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false
  }
  const probe = document.createElement('div')
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;'
  document.body.appendChild(probe)
  getComputedStyle(probe).display
  probe.style.display = 'none'
  supportsDisplayTransition = getComputedStyle(probe).display === 'block'
  probe.remove()
  return supportsDisplayTransition
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay())
}

async function close() {
  const dialog = dialogRef.value
  if (!dialog || !dialog.open) return

  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '')
    const animations = dialog.getAnimations({ subtree: true })
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400)),
      ])
    }
    if (!dialog.hasAttribute('data-closing')) return
    dialog.removeAttribute('data-closing')
  }

  dialog.close()
}

let cleanupListeners = null

onMounted(() => {
  const dialog = dialogRef.value
  if (!dialog) return

  const cleanups = []

  // Route native cancel (Esc / closedby light-dismiss) through exit animation fallback when needed
  const onCancel = (event) => {
    if (!supportsTopLayerExit()) {
      event.preventDefault()
      close()
    }
  }
  dialog.addEventListener('cancel', onCancel)
  cleanups.push(() => dialog.removeEventListener('cancel', onCancel))

  // Light-dismiss fallback for browsers without <dialog closedby="any"> (e.g. Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const onClick = (event) => {
      if (event.target !== dialog) return
      const rect = dialog.getBoundingClientRect()
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width
      if (!inside) close()
    }
    dialog.addEventListener('click', onClick)
    cleanups.push(() => dialog.removeEventListener('click', onClick))
  }

  cleanupListeners = () => {
    for (const fn of cleanups) fn()
  }
})

onBeforeUnmount(() => {
  cleanupListeners?.()
})

defineExpose({ open })
</script>

<template>
  <dialog
    ref="dialogRef"
    class="history-dialog"
    closedby="any"
    aria-labelledby="history-dialog-title"
  >
    <div class="sheet-grab" aria-hidden="true"></div>

    <div class="dialog-header">
      <h2 id="history-dialog-title">History</h2>
      <button type="button" class="close-btn" aria-label="Close history" @click="close">
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </div>

    <div class="game-pills" role="group" aria-label="Filter history by game">
      <button
        type="button"
        class="pill-btn"
        :aria-pressed="selectedGameId === null"
        @click="selectedGameId = null"
      >
        All games
      </button>
      <button
        v-for="game in selectableGames"
        :key="game.id"
        type="button"
        class="pill-btn"
        :aria-pressed="selectedGameId === game.id"
        @click="selectedGameId = game.id"
      >
        {{ game.name }}
      </button>
    </div>

    <div v-if="perGameStats" class="stats-row">
      <div class="stat-box">
        <span class="stat-value">{{ perGameStats.current }}d</span>
        <span class="stat-label">Current streak</span>
      </div>
      <div class="stat-box">
        <span class="stat-value">{{ perGameStats.longest }}d</span>
        <span class="stat-label">Longest streak</span>
      </div>
      <div class="stat-box">
        <span class="stat-value">{{ perGameStats.monthDone }}/{{ perGameStats.monthDone + perGameStats.monthMissed }}</span>
        <span class="stat-label">Month done</span>
      </div>
    </div>

    <div v-else class="stats-row">
      <div class="stat-box">
        <span class="stat-value">{{ allGamesStats.perfectDays }}</span>
        <span class="stat-label">Perfect days</span>
      </div>
      <div class="stat-box">
        <span class="stat-value">{{ allGamesStats.totalTicks }}</span>
        <span class="stat-label">Month ticks</span>
      </div>
      <div class="stat-box">
        <span class="stat-value">{{ allGamesStats.trackedGames }}</span>
        <span class="stat-label">Games tracked</span>
      </div>
    </div>

    <div class="month-nav">
      <button type="button" class="nav-btn" aria-label="Previous month" @click="prevMonth">
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="m15 18-6-6 6-6" />
        </svg>
      </button>
      <span class="month-title">{{ monthLabel }}</span>
      <button
        type="button"
        class="nav-btn"
        aria-label="Next month"
        :disabled="isCurrentMonth"
        @click="nextMonth"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="m9 18 6-6-6-6" />
        </svg>
      </button>
    </div>

    <div class="calendar-weekdays" aria-hidden="true">
      <span v-for="day in WEEKDAYS" :key="day">{{ day }}</span>
    </div>

    <div class="calendar-grid" role="group" :aria-label="monthLabel">
      <template v-for="(cell, idx) in grid.cells" :key="cell.key || `pad-${idx}`">
        <span v-if="!cell.inMonth" class="day-pad" aria-hidden="true"></span>
        <button
          v-else
          type="button"
          class="day-cell"
          :class="[
            `is-${cell.status}`,
            { 'is-selected': selectedGameId === null && selectedDayKey === cell.key },
          ]"
          :disabled="!cell.editable"
          :aria-pressed="selectedGame ? cell.status === 'done' : selectedDayKey === cell.key"
          :aria-label="cellAriaLabel(cell)"
          @click="handleCellClick(cell)"
        >
          <span class="day-num">{{ cell.dayNum }}</span>
          <span v-if="selectedGame" class="day-dot" aria-hidden="true"></span>
          <span
            v-else-if="cell.trackedCount > 0 && cell.status !== 'future'"
            class="day-frac"
            aria-hidden="true"
          >
            {{ cell.doneCount }}/{{ cell.trackedCount }}
          </span>
        </button>
      </template>
    </div>

    <div v-if="selectedDayCell" class="day-breakdown">
      <div class="breakdown-head">
        <strong>{{ formatDayLabel(selectedDayCell.key) }}</strong>
        <span class="breakdown-sub">
          {{ selectedDayCell.doneCount }}/{{ selectedDayCell.trackedCount }} done
        </span>
      </div>
      <ul role="list" class="breakdown-list">
        <li v-for="item in selectedDayCell.perGame" :key="item.id" class="breakdown-row">
          <span class="breakdown-name">{{ item.name }}</span>
          <button
            type="button"
            class="btn btn-compact breakdown-toggle"
            :class="{ 'is-done': item.status === 'done' }"
            :disabled="!item.editable"
            :aria-pressed="item.status === 'done'"
            @click="handleBreakdownToggle(item.id)"
          >
            {{ item.status === 'done' ? 'Done' : 'Mark done' }}
          </button>
        </li>
      </ul>
    </div>

    <div class="legend-row">
      <span class="legend-item"><span class="legend-swatch is-done"></span>Done</span>
      <span class="legend-item"><span class="legend-swatch is-missed"></span>Missed</span>
      <span class="legend-item"><span class="legend-swatch is-pending"></span>Today</span>
      <span class="legend-hint">
        {{ selectedGame ? 'Click any past day to toggle.' : 'Click a day to toggle games.' }}
      </span>
    </div>
  </dialog>
</template>

<style scoped>
.history-dialog {
  width: min(calc(100vw - 1.5rem), 32rem);
  max-height: calc(100dvh - 2rem);
  overflow-y: auto;
  margin: auto;
  padding: 1.25rem;
  border-radius: 1rem;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 24px 48px rgba(0, 0, 0, 0.36);

  opacity: 0;
  transition-property: opacity, transform, display, overlay;
  transition-duration: 0.22s;
  transition-timing-function: var(--ease-out);
  transition-behavior: allow-discrete;
}

@media (prefers-reduced-motion: no-preference) {
  .history-dialog {
    transform: translateY(12px) scale(0.98);
  }
}

.history-dialog[open]:where(:not([data-closing])) {
  display: flex;
  flex-direction: column;
  gap: 0.875rem;
  opacity: 1;

  @starting-style {
    opacity: 0;
  }

  @media (prefers-reduced-motion: no-preference) {
    transform: translateY(0) scale(1);

    @starting-style {
      transform: translateY(12px) scale(0.98);
    }
  }
}

.history-dialog[open][data-closing] {
  display: flex;
  flex-direction: column;
  gap: 0.875rem;
}

.history-dialog::backdrop {
  background-color: rgba(10, 10, 12, 0);
  transition-property: background-color, display, overlay;
  transition-duration: 0.22s;
  transition-timing-function: var(--ease-out);
  transition-behavior: allow-discrete;
}

.history-dialog[open]:where(:not([data-closing]))::backdrop {
  background-color: rgba(10, 10, 12, 0.58);

  @starting-style {
    background-color: rgba(10, 10, 12, 0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .history-dialog,
  .history-dialog::backdrop {
    transition-duration: 0.1s;
  }
}

.sheet-grab {
  display: none;
  width: 2.25rem;
  height: 0.25rem;
  border-radius: 999px;
  background: var(--border);
  margin: -0.25rem auto 0;
}

@media (max-width: 639px) {
  .history-dialog {
    position: fixed;
    inset: auto 0 0 0;
    width: 100%;
    max-width: none;
    max-height: 90dvh;
    margin: 0;
    border-radius: 1rem 1rem 0 0;
    border-bottom: 0;
    padding-bottom: max(1.25rem, env(safe-area-inset-bottom, 0px));
  }

  @media (prefers-reduced-motion: no-preference) {
    .history-dialog {
      transform: translateY(100%);
    }

    .history-dialog[open]:where(:not([data-closing])) {
      transform: translateY(0);

      @starting-style {
        transform: translateY(100%);
      }
    }
  }

  .sheet-grab {
    display: block;
  }
}

.dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

h2 {
  margin: 0;
  font-size: 1.125rem;
  font-weight: 600;
}

.close-btn {
  min-inline-size: 2.75rem;
  min-block-size: 2.75rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  color: var(--text-muted);
  display: grid;
  place-items: center;
  cursor: pointer;
}

.close-btn:hover {
  background: var(--surface-raised);
  color: var(--text);
}

.game-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.pill-btn {
  min-block-size: max(2rem, var(--target-size));
  padding: 0.25rem 0.7rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: 0.8125rem;
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color 0.15s var(--ease-out),
    border-color 0.15s var(--ease-out),
    color 0.15s var(--ease-out);
}

.pill-btn[aria-pressed='true'] {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-contrast);
  font-weight: 600;
}

.stats-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.5rem;
}

.stat-box {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  padding: 0.625rem 0.75rem;
  border-radius: 0.625rem;
  background: var(--surface-raised);
  border: 1px solid var(--border);
}

.stat-value {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 1.125rem;
  font-weight: 600;
  color: var(--text);
}

.stat-label {
  font-size: 0.72rem;
  color: var(--text-muted);
}

.month-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.month-title {
  font-size: 0.9375rem;
  font-weight: 600;
}

.nav-btn {
  min-inline-size: max(2.25rem, var(--target-size));
  min-block-size: max(2.25rem, var(--target-size));
  border-radius: 0.5rem;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  display: grid;
  place-items: center;
  cursor: pointer;
}

.nav-btn:hover:not(:disabled) {
  background: var(--surface-raised);
}

.nav-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.calendar-weekdays {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 0.3rem;
  text-align: center;
  font-size: 0.72rem;
  font-weight: 500;
  color: var(--text-muted);
}

.calendar-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 0.3rem;
}

.day-pad {
  display: block;
}

.day-cell {
  position: relative;
  min-block-size: 2.85rem;
  min-inline-size: 0;
  padding: 0.25rem 0.125rem;
  border-radius: 0.5rem;
  border: 1px solid var(--border);
  background: var(--surface-raised);
  color: var(--text);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.15rem;
  cursor: pointer;
  transition:
    background-color 0.15s var(--ease-out),
    border-color 0.15s var(--ease-out);
}

.day-cell:hover:not(:disabled) {
  filter: brightness(1.08);
}

.day-cell:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.day-num {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1;
}

.day-dot {
  width: 0.375rem;
  height: 0.375rem;
  border-radius: 999px;
  background: transparent;
}

.day-frac {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.65rem;
  line-height: 1;
  color: var(--text-secondary);
}

.day-cell.is-done,
.day-cell.is-all-done {
  background: var(--done-bg);
  border-color: var(--done-border);
}

.day-cell.is-done .day-dot {
  background: var(--done-text);
}

.day-cell.is-all-done .day-frac {
  color: var(--done-text);
}

.day-cell.is-partial {
  background: var(--urgent-bg);
  border-color: var(--urgent-border);
}

.day-cell.is-partial .day-frac {
  color: var(--urgent-text);
}

.day-cell.is-missed {
  background: color-mix(in srgb, var(--danger) 10%, var(--surface));
  border-color: color-mix(in srgb, var(--danger) 38%, var(--border));
}

.day-cell.is-missed .day-dot {
  background: var(--danger);
}

.day-cell.is-pending {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
}

.day-cell.is-untracked {
  background: transparent;
  color: var(--text-muted);
}

.day-cell.is-selected {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.day-breakdown {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.75rem;
  border-radius: 0.625rem;
  background: var(--surface-raised);
  border: 1px solid var(--border);
}

.breakdown-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 0.8125rem;
}

.breakdown-sub {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  color: var(--text-muted);
}

.breakdown-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}

.breakdown-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.8125rem;
}

.breakdown-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.breakdown-toggle {
  min-block-size: 2rem;
  padding: 0.2rem 0.65rem;
  font-size: 0.75rem;
}

.breakdown-toggle.is-done {
  background: var(--done-bg);
  border-color: var(--done-border);
  color: var(--done-text);
}

.legend-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.625rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--border);
  font-size: 0.72rem;
  color: var(--text-muted);
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.legend-swatch {
  width: 0.625rem;
  height: 0.625rem;
  border-radius: 0.2rem;
  border: 1px solid var(--border);
}

.legend-swatch.is-done {
  background: var(--done-bg);
  border-color: var(--done-text);
}

.legend-swatch.is-missed {
  background: color-mix(in srgb, var(--danger) 14%, var(--surface));
  border-color: var(--danger);
}

.legend-swatch.is-pending {
  border-color: var(--accent);
}

.legend-hint {
  margin-inline-start: auto;
}
</style>
