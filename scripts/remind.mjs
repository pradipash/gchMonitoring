import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { cert, initializeApp } from 'firebase-admin/app'
import { getFirestore, Timestamp } from 'firebase-admin/firestore'
import { findDueGames, formatDiscordPayload } from '../src/lib/remind.js'
import { nextReset } from '../src/lib/reset.js'

async function postToDiscord(webhookUrl, payload) {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Discord webhook failed (${res.status}): ${body}`)
  }
}

function parseArgs(argv) {
  const args = { dryRun: false, fixture: null, now: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--fixture') args.fixture = argv[++i]
    else if (arg === '--now') args.now = argv[++i]
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const now = args.now ? new Date(args.now) : new Date()

  if (args.fixture) {
    const raw = JSON.parse(readFileSync(args.fixture, 'utf8'))
    const due = findDueGames(raw, now)
    console.log(`[fixture] Evaluated ${raw.length} games at ${now.toISOString()}: ${due.length} due.`)
    if (due.length > 0) {
      console.log(formatDiscordPayload(due, now, { roleId: process.env.DISCORD_ROLE_ID }).content)
    }
    return
  }

  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT
  const ownerUid = process.env.OWNER_UID
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL

  if (!serviceAccountJson || !ownerUid) {
    throw new Error('Missing FIREBASE_SERVICE_ACCOUNT or OWNER_UID environment variable.')
  }
  if (!args.dryRun && !webhookUrl) {
    throw new Error('Missing DISCORD_WEBHOOK_URL environment variable.')
  }

  const app = initializeApp({ credential: cert(JSON.parse(serviceAccountJson)) })
  const db = getFirestore(app)
  const snap = await db.collection(`users/${ownerUid}/games`).get()

  const entries = snap.docs.map((docSnap) => ({
    ref: docSnap.ref,
    data: { id: docSnap.id, ...docSnap.data() },
  }))

  const dueData = findDueGames(
    entries.map((e) => e.data),
    now,
  )

  if (dueData.length === 0) {
    console.log(`Checked ${entries.length} games at ${now.toISOString()}: no reminders due.`)
    return
  }

  const payload = formatDiscordPayload(dueData, now, { roleId: process.env.DISCORD_ROLE_ID })
  if (args.dryRun) {
    console.log('[dry-run] Would send Discord reminder:')
    console.log(JSON.stringify(payload, null, 2))
    return
  }

  await postToDiscord(webhookUrl, payload)

  const entryById = new Map(entries.map((e) => [e.data.id, e]))
  await Promise.all(
    dueData.map((game) =>
      entryById.get(game.id).ref.update({
        lastRemindedFor: Timestamp.fromDate(nextReset(game, now)),
      }),
    ),
  )

  console.log(`Sent reminder for ${dueData.length} game(s): ${dueData.map((g) => g.name).join(', ')}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
