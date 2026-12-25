import {
  DEFAULT_REMIND_BEFORE_MIN,
  formatDurationShort,
  isDone,
  msUntilReset,
  nextReset,
  toMillis,
} from './reset.js'

export function parseRoleId(raw) {
  if (raw == null) return null
  const trimmed = String(raw).trim()
  const match = trimmed.match(/^(?:<@&)?(\d{15,22})>?$/)
  return match ? match[1] : null
}

export function findDueGames(games, now = new Date()) {
  return games
    .filter((game) => {
      if (!game.remindersEnabled || game.hidden || isDone(game, now)) return false
      const leadMin = game.remindBeforeMin ?? DEFAULT_REMIND_BEFORE_MIN
      const withinWindow = msUntilReset(game, now) <= leadMin * 60_000
      const targetResetMs = nextReset(game, now).getTime()
      const alreadySent = toMillis(game.lastRemindedFor) === targetResetMs
      return withinWindow && !alreadySent
    })
    .sort((a, b) => msUntilReset(a, now) - msUntilReset(b, now))
}

export function formatDiscordMessage(dueGames, now = new Date()) {
  const lines = dueGames.map((game) => {
    const serverPart = game.server ? ` (${game.server})` : ''
    const left = formatDurationShort(msUntilReset(game, now))
    return `• **${game.name}**${serverPart} — resets in **${left}**`
  })
  return `⏰ **Daily reset approaching — not done yet:**\n${lines.join('\n')}`
}

export function formatDiscordPayload(dueGames, now = new Date(), { roleId } = {}) {
  const cleanRoleId = parseRoleId(roleId)
  const body = formatDiscordMessage(dueGames, now)
  if (!cleanRoleId) {
    return { content: body }
  }
  return {
    content: `<@&${cleanRoleId}>\n${body}`,
    allowed_mentions: { roles: [cleanRoleId] },
  }
}
