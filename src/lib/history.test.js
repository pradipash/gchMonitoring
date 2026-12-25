import { describe, expect, it } from 'vitest'
import {
  buildMonthGrid,
  calculateStreaks,
  cycleKey,
  getGameColor,
  shiftCycleKey,
} from './history.js'

describe('history and streak calculations', () => {
  const ba = {
    id: 'ba',
    name: 'Blue Archive',
    resetHour: 4,
    resetMinute: 0,
    utcOffsetMin: 540, // UTC+9 -> 19:00 UTC
  }
  const ak = {
    id: 'ak',
    name: 'Arknights',
    resetHour: 4,
    resetMinute: 0,
    utcOffsetMin: -420, // UTC-7 -> 11:00 UTC
  }

  it('computes server cycleKey across reset boundaries and offsets', () => {
    // 2026-12-25 18:59 UTC => 2026-12-26 03:59 UTC+9 -> still 2026-12-25 cycle
    expect(cycleKey(ba, new Date('2026-12-25T18:59:59Z'))).toBe('2026-12-25')
    // 2026-12-25 19:00 UTC => 2026-12-26 04:00 UTC+9 -> new 2026-12-26 cycle
    expect(cycleKey(ba, new Date('2026-12-25T19:00:00Z'))).toBe('2026-12-26')

    // 2026-12-25 10:59 UTC => 2026-12-25 03:59 UTC-7 -> still 2026-12-24 cycle
    expect(cycleKey(ak, new Date('2026-12-25T10:59:59Z'))).toBe('2026-12-24')
    // 2026-12-25 11:00 UTC => 2026-12-25 04:00 UTC-7 -> 2026-12-25 cycle
    expect(cycleKey(ak, new Date('2026-12-25T11:00:00Z'))).toBe('2026-12-25')

    expect(shiftCycleKey('2026-12-31', 1)).toBe('2027-01-01')
    expect(shiftCycleKey('2026-03-01', -1)).toBe('2026-02-28')
  })

  it('preserves active streak before today is done and drops to 0 after a missed day', () => {
    const now = new Date('2026-12-25T12:00:00Z') // BA cycle = 2026-12-25

    // Done yesterday and day before, not yet done today -> streak stays 2
    const activePending = {
      ...ba,
      completedDays: ['2026-12-20', '2026-12-21', '2026-12-23', '2026-12-24'],
    }
    expect(calculateStreaks(activePending, now)).toEqual({
      current: 2,
      longest: 2,
      doneToday: false,
    })

    // Done today as well -> streak becomes 3
    const activeDone = {
      ...activePending,
      completedDays: [...activePending.completedDays, '2026-12-25'],
    }
    expect(calculateStreaks(activeDone, now)).toEqual({
      current: 3,
      longest: 3,
      doneToday: true,
    })

    // Missed yesterday (last done Dec 23) -> current streak 0, longest 2
    const broken = {
      ...ba,
      completedDays: ['2026-12-22', '2026-12-23'],
    }
    expect(calculateStreaks(broken, now)).toEqual({
      current: 0,
      longest: 2,
      doneToday: false,
    })
  })

  it('builds single-game and all-games month grids with missed, done, pending, untracked, and future cells', () => {
    const now = new Date('2026-12-25T12:00:00Z') // BA cycle = 2026-12-25, AK cycle = 2026-12-25
    const games = [
      {
        ...ba,
        trackingSince: '2026-12-22',
        completedDays: ['2026-12-22', '2026-12-24', '2026-12-25'],
      },
      {
        ...ak,
        trackingSince: '2026-12-22',
        completedDays: ['2026-12-22', '2026-12-23'],
      },
    ]

    const single = buildMonthGrid(2026, 11, games, 'ba', now)
    const byKey = new Map(single.cells.map((c) => [c.key, c]))
    expect(byKey.get('2026-12-21').status).toBe('untracked')
    expect(byKey.get('2026-12-22').status).toBe('done')
    expect(byKey.get('2026-12-23').status).toBe('missed')
    expect(byKey.get('2026-12-25').status).toBe('done')
    expect(byKey.get('2026-12-26').status).toBe('future')
    expect(single.summary).toEqual({ done: 3, missed: 1 })

    const all = buildMonthGrid(2026, 11, games, 'all', now)
    const allByKey = new Map(all.cells.map((c) => [c.key, c]))
    expect(allByKey.get('2026-12-22').status).toBe('all-done')
    expect(allByKey.get('2026-12-23').status).toBe('partial')
    expect(allByKey.get('2026-12-25').status).toBe('partial')
    expect(allByKey.get('2026-12-22').perGame.map((g) => g.color)).toEqual(['#f4f4f5', '#38bdf8'])
    expect(all.summary.perfectDays).toBe(1)
  })

  it('resolves built-in and custom game colors for calendar dots', () => {
    expect(getGameColor({ id: 'ak', name: 'Arknights' })).toBe('#38bdf8')
    expect(getGameColor({ id: 'zzz', name: 'Zenless Zone Zero' })).toBe('#f97316')
    expect(getGameColor({ id: 'ba', name: 'Blue Archive' })).toBe('#f4f4f5')
    expect(getGameColor({ id: 'ak', name: 'Arknights', color: '#a855f7' })).toBe('#a855f7')
    expect(getGameColor({ id: 'custom', name: 'Wuthering Waves' }, 0)).toMatch(/^#[0-9a-f]{6}$/i)
  })
})
