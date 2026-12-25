import { describe, expect, it } from 'vitest'
import { updateSessionLog, updateTrackedEntries } from './watch-games.mjs'

describe('updateTrackedEntries', () => {
  it('accumulates continuous runtime, prunes closed processes, and resets if reopened', () => {
    const tracker = new Map()

    const first = updateTrackedEntries(
      tracker,
      [
        { ProcessName: 'ZenlessZoneZero', MainWindowTitle: 'ZenlessZoneZero' },
        { ProcessName: 'crosvm', MainWindowTitle: 'Arknights' },
        { ProcessName: 'crosvm', MainWindowTitle: 'Arknights' }, // duplicate
      ],
      1000,
    )
    expect(first).toEqual([
      { process: 'ZenlessZoneZero', title: 'ZenlessZoneZero', runningMs: 0 },
      { process: 'crosvm', title: 'Arknights', runningMs: 0 },
    ])

    // 65 seconds later, crosvm closed while ZenlessZoneZero stayed open
    const second = updateTrackedEntries(
      tracker,
      [{ ProcessName: 'ZenlessZoneZero', MainWindowTitle: 'ZenlessZoneZero' }],
      66_000,
    )
    expect(second).toEqual([
      { process: 'ZenlessZoneZero', title: 'ZenlessZoneZero', runningMs: 65_000 },
    ])

    // crosvm reopens at 70_000 -> its runningMs starts fresh at 0
    const third = updateTrackedEntries(
      tracker,
      [
        { ProcessName: 'ZenlessZoneZero', MainWindowTitle: 'ZenlessZoneZero' },
        { ProcessName: 'crosvm', MainWindowTitle: 'Arknights' },
      ],
      70_000,
    )
    expect(third).toEqual([
      { process: 'ZenlessZoneZero', title: 'ZenlessZoneZero', runningMs: 69_000 },
      { process: 'crosvm', title: 'Arknights', runningMs: 0 },
    ])
  })
})

describe('updateSessionLog', () => {
  it('records >=60s sessions, ignores noisy system processes, updates in-place, and prunes past 72h', () => {
    const sessions = new Map()
    const t0 = 1_700_000_000_000

    // Below 60s -> not logged
    expect(
      updateSessionLog(sessions, [{ process: 'BlueArchive', title: 'Blue Archive', runningMs: 59_000 }], t0),
    ).toEqual([])

    // Crosses 60s -> logged; svchost is ignored
    const first = updateSessionLog(
      sessions,
      [
        { process: 'BlueArchive', title: 'Blue Archive', runningMs: 60_000 },
        { process: 'svchost', title: '', runningMs: 300_000 },
      ],
      t0 + 60_000,
    )
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({
      process: 'BlueArchive',
      firstSeenAt: t0,
      lastSeenAt: t0 + 60_000,
      runningMs: 60_000,
    })

    // Still running 30s later -> updated in place (still 1 session)
    const updated = updateSessionLog(
      sessions,
      [{ process: 'BlueArchive', title: 'Blue Archive', runningMs: 90_000 }],
      t0 + 90_000,
    )
    expect(updated).toHaveLength(1)
    expect(updated[0].lastSeenAt).toBe(t0 + 90_000)
    expect(updated[0].runningMs).toBe(90_000)

    // 73 hours later -> pruned
    const after73h = updateSessionLog(sessions, [], t0 + 73 * 60 * 60 * 1000)
    expect(after73h).toEqual([])
  })
})
