// MerryDrop: Christmas rewards Telegram mini app.
// Users sign in with Telegram, complete tasks, earn naira, and request bank withdrawals that an admin pays by hand.
import express from 'express'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore } from './store.js'

const env = (k, d) => process.env[k] ?? d
const CFG = {
  port: Number(env('PORT', 8790)),
  botToken: env('BOT_TOKEN', ''),
  botUsername: env('BOT_USERNAME', 'MerryDropBot').trim().replace(/^@+/, '').replace(/^https?:\/\/t\.me\//i, ''), // tolerate "@name" or a t.me link
  appUrl: env('APP_URL', '').replace(/\/$/, ''),
  minWithdraw: Number(env('MIN_WITHDRAW', 1000)),   // naira
  refBonus: Number(env('REF_BONUS', 100)),          // naira per real referral (see payReferral for what "real" means)
  refMinTasks: Number(env('REF_MIN_TASKS', 3)),     // tasks the friend must finish before the referral pays
  adminUser: env('ADMIN_USERNAME', 'admin').trim(),
  adminPassword: env('ADMIN_PASSWORD', '') || env('ADMIN_TOKEN', ''),
  budget: Number(env('BUDGET', 1000000)),           // total naira the app may ever credit
  dailyCap: Number(env('DAILY_CAP', 2000)),         // max naira one user can earn per day
  visitSeconds: Number(env('VISIT_SECONDS', 15)),   // time a link task must be open before it can be claimed
  dev: env('DEV', '0') === '1' || process.argv.includes('--dev'),   // local testing only: lets ?dev=<id> stand in for Telegram sign-in
}
if (CFG.dev && !CFG.adminPassword) CFG.adminPassword = 'dev-password'
if (!CFG.dev && (!CFG.botToken || !CFG.adminPassword)) { console.error('[merrydrop] BOT_TOKEN and ADMIN_PASSWORD (or ADMIN_TOKEN) are required (set DEV=1 for local testing)'); process.exit(1) }

// Fail with a plain-English reason (never the connection string) so the host's logs say what to fix.
const db = await openStore().catch(e => {
  const m = String(e?.message || e)
  const hint = /auth|bad auth|authentication/i.test(m) ? 'MongoDB rejected the username or password in MONGODB_URI.'
    : /whitelist|ENOTFOUND|querySrv|Server selection timed out|ECONNREFUSED|timed out/i.test(m) ? 'Could not reach MongoDB. In Atlas > Network Access, allow 0.0.0.0/0, and check the cluster address in MONGODB_URI.'
    : /Invalid scheme|URI|parse/i.test(m) ? 'MONGODB_URI is not a valid connection string (it must start with mongodb+srv:// and contain no < > placeholders).'
    : 'Could not open the database.'
  console.error(`[merrydrop] STARTUP FAILED: ${hint}\n[merrydrop] driver said: ${m.replace(/mongodb(\+srv)?:\/\/[^@\s]+@/g, 'mongodb$1://***@')}`)
  process.exit(1)
})
if (!(await db.findOne('meta', { id: 'budget' }))) await db.insert('meta', { id: 'budget', spent: 0 })

// The must-do task: join the official channel. Telegram confirms membership; nothing is taken on trust.
// It unlocks every other task and is re-checked before each withdrawal.
const chanName = env('REQUIRED_CHANNEL', 'merrydrop').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@+/, '')
const REQ = { id: 'join-channel', chat: '@' + chanName, url: `https://t.me/${chanName}`, reward: Number(env('REQUIRED_REWARD', 50)) }
if (!(await db.findOne('tasks', { id: REQ.id })))
  await db.insert('tasks', { id: REQ.id, title: 'Join the official MerryDrop channel', brand: 'Required · verified automatically', type: 'telegram', chat: REQ.chat, url: REQ.url, reward: REQ.reward, required: true, active: true, sort: -1000, createdAt: new Date().toISOString() })
const requiredDone = async tgId => !!(await db.findOne('completions', { userId: tgId, taskId: REQ.id, status: 'approved' }))

const now = () => new Date().toISOString()
const today = () => new Date().toISOString().slice(0, 10)
const uid = (p) => p + crypto.randomBytes(4).toString('hex').toUpperCase()
class UserError extends Error { constructor(m, s = 400) { super(m); this.status = s } }

/* ── Telegram sign-in: verify the initData the mini app sends ───────────── */
function verifyInitData(raw) {
  const params = new URLSearchParams(raw || '')
  const hash = params.get('hash'); if (!hash) return null
  params.delete('hash')
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n')
  const secret = crypto.createHmac('sha256', 'WebAppData').update(CFG.botToken).digest()
  const sig = crypto.createHmac('sha256', secret).update(check).digest('hex')
  if (sig.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(hash))) return null
  if (Date.now() / 1000 - Number(params.get('auth_date') || 0) > 86400) return null   // older than a day
  try { return { user: JSON.parse(params.get('user')), startParam: params.get('start_param') || '' } } catch { return null }
}

async function signIn(req) {
  let tg
  if (CFG.dev && req.query.dev) tg = { user: { id: Number(req.query.dev), first_name: 'Tester ' + req.query.dev, username: 'tester' + req.query.dev }, startParam: String(req.query.ref || '') }
  else tg = verifyInitData(req.get('x-init-data'))
  if (!tg || !tg.user?.id) throw new UserError('Open MerryDrop from Telegram to sign in.', 401)
  const tgId = Number(tg.user.id)
  let user = await db.findOne('users', { tgId })
  if (!user) {
    // Referral: from the mini app start param, or remembered from the bot's /start
    const pending = await db.findOne('meta', { id: 'ref:' + tgId })
    const ref = Number(String(tg.startParam || pending?.ref || '').replace(/^ref_/, '')) || null
    const referrer = ref && ref !== tgId ? await db.findOne('users', { tgId: ref }) : null
    user = {
      tgId, name: [tg.user.first_name, tg.user.last_name].filter(Boolean).join(' '), username: tg.user.username || '',
      balance: 0, earned: 0, dayKey: today(), dayEarned: 0, referredBy: referrer ? referrer.tgId : null, refPaid: false,
      refStatus: referrer ? 'waiting' : null,
      refCount: 0, refEarned: 0, refPaidCount: 0, banned: false, createdAt: now(),
    }
    await db.insert('users', user)
    if (referrer) await db.update('users', { tgId: referrer.tgId }, { $inc: { refCount: 1 } })
  }
  if (user.banned) throw new UserError('This account is suspended. Contact support.', 403)
  return user
}

/* ── Money: every credit goes through here (budget, daily cap, referral) ── */
async function credit(tgId, amount, reason, { skipCap = false } = {}) {
  const user = await db.findOne('users', { tgId })
  if (!user || user.banned) throw new UserError('Account unavailable.')
  const dayEarned = user.dayKey === today() ? user.dayEarned : 0
  if (!skipCap && dayEarned + amount > CFG.dailyCap) throw new UserError(`Daily limit reached (₦${CFG.dailyCap.toLocaleString()}). Come back tomorrow.`)
  // Reserve from the budget atomically so the app can never pay out more than BUDGET
  const ok = await db.updateIf('meta', { id: 'budget', spent: { $lte: CFG.budget - amount } }, { $inc: { spent: amount } })
  if (!ok) throw new UserError('This round of rewards is fully claimed. Watch the channel for the next drop.')
  await db.update('users', { tgId }, { $set: { dayKey: today(), dayEarned: dayEarned + amount }, $inc: { balance: amount, earned: amount } })
  console.log(`[credit] ${tgId} +₦${amount} ${reason}`)
}

/* ── Referrals: one simple rule ─────────────────────────────────────────────
   The inviter is paid once, when the invited friend has completed REF_MIN_TASKS tasks (3 by default). Join tasks are
   verified with Telegram, so the friend has to really join each channel. Sign-ups that do nothing earn nothing. */
async function onTaskApproved(tgId) {
  const user = await db.findOne('users', { tgId })
  if (!user?.referredBy || user.refPaid) return
  if ((await db.count('completions', { userId: tgId, status: 'approved' })) < CFG.refMinTasks) return
  const referrer = await db.findOne('users', { tgId: user.referredBy }); if (!referrer || referrer.banned) return
  await payReferral(user, referrer)
}
async function payReferral(user, referrer) {
  const locked = await db.updateIf('users', { tgId: user.tgId, refPaid: false }, { $set: { refPaid: true, refStatus: 'paid', refPaidDay: today(), refPaidAt: now() } })
  if (!locked) return
  try {
    await credit(referrer.tgId, CFG.refBonus, `referral ${user.tgId}`, { skipCap: true })
    await db.update('users', { tgId: referrer.tgId }, { $inc: { refEarned: CFG.refBonus, refPaidCount: 1 } })
    tgSend(referrer.tgId, `Your friend ${user.name} completed ${CFG.refMinTasks} tasks. +₦${CFG.refBonus} added to your MerryDrop balance.`)
  } catch (e) { await db.update('users', { tgId: user.tgId }, { $set: { refPaid: false, refStatus: 'waiting' } }); console.warn('[referral]', e.message) }
}

/* ── Telegram Bot API ───────────────────────────────────────────────────── */
async function tg(method, body) {
  if (!CFG.botToken) return null
  const r = await fetch(`https://api.telegram.org/bot${CFG.botToken}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (!j.ok) throw new Error(j.description || `Telegram ${method} failed`)
  return j.result
}
const tgSend = (chatId, text, extra = {}) => tg('sendMessage', { chat_id: chatId, text, ...extra }).catch(e => console.warn('[bot] send', e.message))
async function isMember(chat, userId) {
  const m = await tg('getChatMember', { chat_id: chat, user_id: userId })
  if (['member', 'administrator', 'creator'].includes(m?.status)) return true
  return m?.status === 'restricted' && !!m.is_member
}
const openButton = (label = 'Open MerryDrop') => ({ reply_markup: { inline_keyboard: [[{ text: label, web_app: { url: CFG.appUrl } }]] } })

async function botLoop() {
  if (!CFG.botToken || !CFG.appUrl) return console.log('[bot] not started (needs BOT_TOKEN and APP_URL)')
  await tg('deleteWebhook', {}).catch(() => {})
  await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'MerryDrop', web_app: { url: CFG.appUrl } } }).catch(e => console.warn('[bot] menu', e.message))
  // The required-channel check only works if the bot is an admin of that channel. Say so loudly if not.
  try { const bot = await tg('getMe', {}); const m = await tg('getChatMember', { chat_id: REQ.chat, user_id: bot.id }); console.log(m.status === 'administrator' ? `[bot] can verify joins in ${REQ.chat}` : `[bot] WARNING: make @${bot.username} an admin of ${REQ.chat}, or the required task cannot be verified`) }
  catch (e) { console.warn(`[bot] WARNING: cannot check ${REQ.chat} (${e.message}). Add the bot as an admin of the channel.`) }
  console.log('[bot] polling for messages')
  let offset = 0
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] })
      for (const u of updates || []) {
        offset = u.update_id + 1
        const m = u.message; if (!m?.text || !m.from) continue
        if (m.text.startsWith('/start')) {
          const payload = m.text.split(' ')[1] || ''
          if (payload.startsWith('ref_') && !(await db.findOne('users', { tgId: m.from.id })) && !(await db.findOne('meta', { id: 'ref:' + m.from.id })))
            await db.insert('meta', { id: 'ref:' + m.from.id, ref: payload })
          await tgSend(m.chat.id, `Welcome to MerryDrop, ${m.from.first_name}!\n\nComplete simple tasks, earn naira and withdraw straight to your bank account.\n\nTap below to start.`, openButton())
        } else {
          await tgSend(m.chat.id, 'Tap the button to open MerryDrop.', openButton())
        }
      }
    } catch (e) { console.warn('[bot]', e.message); await new Promise(r => setTimeout(r, 5000)) }
  }
}

/* ── App ─────────────────────────────────────────────────────────────── */
const app = express()
app.use(express.json({ limit: '50kb' }))
const ROOT = path.dirname(fileURLToPath(import.meta.url))
app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }))
const h = fn => async (req, res) => {
  try { res.json(await fn(req, res)) } catch (e) { if (!e.status) console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Try again.' }) }
}
const authed = fn => h(async req => fn(req, await signIn(req)))
/* ── Admin sign-in: username + password, then a 12-hour session ────────────
   Credentials come from ADMIN_USERNAME / ADMIN_PASSWORD on the host. Sessions are stored hashed so a redeploy
   doesn't sign you out. Five wrong tries from one address lock sign-in for 15 minutes. */
const sha = s => crypto.createHash('sha256').update(s).digest('hex')
const same = (a, b) => { const x = Buffer.from(sha(String(a))), y = Buffer.from(sha(String(b))); return crypto.timingSafeEqual(x, y) }
const adminFails = new Map()
const admin = fn => h(async req => {
  const t = req.get('x-admin-token') || ''
  const s = t && await db.findOne('meta', { id: 'adminsess:' + sha(t) })
  if (!s || new Date(s.exp) < new Date()) throw new UserError('Please sign in', 401)
  return fn(req)
})

const publicUser = u => ({ tgId: u.tgId, name: u.name, username: u.username, balance: u.balance, earned: u.earned, refCount: u.refCount, refEarned: u.refEarned, refPaidCount: u.refPaidCount || 0, todayEarned: u.dayKey === today() ? u.dayEarned : 0 })

app.get('/api/health', h(async () => ({ ok: true, time: now() })))

app.get('/api/me', authed(async (req, user) => {
  const budget = await db.findOne('meta', { id: 'budget' })
  return {
    user: publicUser(user),
    config: { minWithdraw: CFG.minWithdraw, refBonus: CFG.refBonus, refMinTasks: CFG.refMinTasks, dailyCap: CFG.dailyCap, visitSeconds: CFG.visitSeconds },
    refLink: `https://t.me/${CFG.botUsername}?start=ref_${user.tgId}`,
    pool: { left: Math.max(0, CFG.budget - budget.spent), total: CFG.budget },
    pendingWithdrawal: await db.findOne('withdrawals', { tgId: user.tgId, status: 'pending' }),
  }
}))

app.get('/api/tasks', authed(async (req, user) => {
  const tasks = await db.find('tasks', { active: true }, { sort: { sort: 1 } })
  const mine = await db.find('completions', { userId: user.tgId })
  const by = Object.fromEntries(mine.map(c => [c.taskId, c]))
  const unlocked = by[REQ.id]?.status === 'approved'
  const out = []
  for (const t of tasks) {
    if (t.maxCompletions && !by[t.id] && (await db.count('completions', { taskId: t.id, status: { $in: ['approved', 'pending'] } })) >= t.maxCompletions) continue  // slots gone
    const c = by[t.id]
    out.push({ id: t.id, title: t.title, brand: t.brand, type: t.type, url: t.url, reward: t.reward, proofHint: t.proofHint || '',
      status: c ? c.status : 'open', startedAt: c?.startedAt || null, note: c?.note || '', required: t.id === REQ.id, locked: t.id !== REQ.id && !unlocked })
  }
  return out
}))

app.post('/api/tasks/:id/start', authed(async (req, user) => {
  const t = await db.findOne('tasks', { id: req.params.id, active: true }); if (!t) throw new UserError('Task not found', 404)
  if (t.id !== REQ.id && !(await requiredDone(user.tgId))) throw new UserError('Join the MerryDrop channel first. It unlocks every other task.', 403)
  const c = await db.findOne('completions', { userId: user.tgId, taskId: t.id })
  if (!c) await db.insert('completions', { id: uid('C'), userId: user.tgId, taskId: t.id, status: 'started', reward: t.reward, startedAt: now(), createdAt: now() })
  return { ok: true }
}))

app.post('/api/tasks/:id/claim', authed(async (req, user) => {
  const t = await db.findOne('tasks', { id: req.params.id, active: true }); if (!t) throw new UserError('Task not found', 404)
  const isReq = t.id === REQ.id
  if (!isReq && !(await requiredDone(user.tgId))) throw new UserError('Join the MerryDrop channel first. It unlocks every other task.', 403)
  let c = await db.findOne('completions', { userId: user.tgId, taskId: t.id })
  if (c && ['approved', 'pending'].includes(c.status)) throw new UserError(c.status === 'approved' ? 'Already claimed.' : 'Already submitted, waiting for review.')
  if (!c) { c = { id: uid('C'), userId: user.tgId, taskId: t.id, status: 'started', reward: t.reward, startedAt: now(), createdAt: now() }; await db.insert('completions', c) }

  if (t.type === 'telegram') {
    let joined = false
    try { joined = CFG.dev && req.query.dev ? true : await isMember(t.chat, user.tgId) } catch (e) { console.warn('[task] member check', t.chat, e.message); throw new UserError('Could not check right now. Try again in a minute.') }
    if (!joined) {
      // Every false "I joined" is counted. Saying so plainly is what keeps people honest.
      const fails = ((c.failedChecks || 0) + 1); await db.update('completions', { id: c.id }, { $set: { failedChecks: fails, lastFailedAt: now() } })
      if (fails >= 3) console.warn(`[task] ${user.tgId} failed membership check ${fails}x on ${t.id}`)
      throw new UserError(fails >= 3
        ? `You still haven't joined ${isReq ? 'the MerryDrop channel' : 'this group'}. Our system checks every claim with Telegram. Repeated false claims can get your account suspended.`
        : `You haven't joined ${isReq ? 'the MerryDrop channel' : 'this group'} yet. We check every join automatically with Telegram. Tap Join, join, then tap Verify.`)
    }
  } else if (t.type === 'visit') {
    const secs = (Date.now() - new Date(c.startedAt).getTime()) / 1000
    if (secs < CFG.visitSeconds) throw new UserError(`Spend a little longer on it. Try again in ${Math.ceil(CFG.visitSeconds - secs)}s.`)
  } else if (t.type === 'proof') {
    const proof = String(req.body?.proof || '').trim().slice(0, 300)
    if (proof.length < 2) throw new UserError('Add your proof first.')
    const dup = await db.findOne('completions', { taskId: t.id, proofKey: proof.toLowerCase(), userId: { $ne: user.tgId } })
    await db.update('completions', { id: c.id }, { $set: { status: 'pending', proof, proofKey: proof.toLowerCase(), dupOf: dup ? dup.userId : null, submittedAt: now() } })
    return { status: 'pending', message: 'Submitted. We\'ll review it soon.' }
  }
  // Auto-verified tasks: lock the completion first so a double tap can't pay twice, then credit
  const locked = await db.updateIf('completions', { id: c.id, status: { $in: ['started', 'rejected'] } }, { $set: { status: 'approved', approvedAt: now() } })
  if (!locked) throw new UserError('Already claimed.')
  try { await credit(user.tgId, t.reward, `task ${t.id}`, { skipCap: isReq }) } catch (e) { await db.update('completions', { id: c.id }, { $set: { status: 'started' } }); throw e }
  await onTaskApproved(user.tgId)
  return { status: 'approved', message: `+₦${t.reward} added to your balance.` }
}))

app.get('/api/withdrawals', authed(async (req, user) => db.find('withdrawals', { tgId: user.tgId }, { sort: { createdAt: -1 }, limit: 20 })))

app.post('/api/withdraw', authed(async (req, user) => {
  const b = req.body || {}
  const amount = Math.floor(Number(b.amount))
  const bank = String(b.bank || '').trim().slice(0, 60), accountNumber = String(b.accountNumber || '').replace(/\D/g, ''), accountName = String(b.accountName || '').trim().slice(0, 80)
  if (!bank || !accountName) throw new UserError('Fill in your bank and account name.')
  if (accountNumber.length !== 10) throw new UserError('Account number must be 10 digits.')
  if (!(amount >= CFG.minWithdraw)) throw new UserError(`Minimum withdrawal is ₦${CFG.minWithdraw.toLocaleString()}.`)
  if (await db.findOne('withdrawals', { tgId: user.tgId, status: 'pending' })) throw new UserError('You already have a withdrawal being processed.')
  // Leaving the channel after collecting the reward is caught here.
  let stillIn = true
  try { stillIn = CFG.dev && req.query.dev ? true : await isMember(REQ.chat, user.tgId) } catch (e) { console.warn('[withdraw] member check', e.message); throw new UserError('Could not confirm your account right now. Try again in a minute.') }
  if (!stillIn) throw new UserError('You left the MerryDrop channel. Rejoin it to withdraw. Membership is checked automatically.')
  // Take the money off the balance first; this only succeeds if the balance still covers it
  const ok = await db.updateIf('users', { tgId: user.tgId, balance: { $gte: amount } }, { $inc: { balance: -amount } })
  if (!ok) throw new UserError('Not enough balance.')
  const shared = await db.find('withdrawals', { accountNumber, tgId: { $ne: user.tgId } }, { limit: 5 })
  const w = { id: uid('W'), tgId: user.tgId, name: user.name, username: user.username, amount, bank, accountNumber, accountName, status: 'pending',
    flags: shared.length ? [`bank account also used by ${[...new Set(shared.map(s => s.tgId))].join(', ')}`] : [], createdAt: now() }
  await db.insert('withdrawals', w)
  return { ok: true, withdrawal: w }
}))

/* ── Admin ───────────────────────────────────────────────────────────── */
app.post('/api/admin/login', h(async req => {
  const ip = String(req.get('x-forwarded-for') || req.socket.remoteAddress || '').split(',')[0].trim()
  const f = adminFails.get(ip); if (f && f.until > Date.now()) throw new UserError(`Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} minutes.`, 429)
  const { username = '', password = '' } = req.body || {}
  const ok = same(String(username).trim().toLowerCase(), CFG.adminUser.toLowerCase()) & same(password, CFG.adminPassword)
  if (!ok) { const n = (f?.n || 0) + 1; adminFails.set(ip, { n, until: n >= 5 ? Date.now() + 15 * 60e3 : 0 }); console.warn(`[admin] failed sign-in from ${ip} (${n})`); throw new UserError('Wrong username or password', 401) }
  adminFails.delete(ip)
  const token = crypto.randomBytes(32).toString('base64url')
  await db.insert('meta', { id: 'adminsess:' + sha(token), exp: new Date(Date.now() + 12 * 3600e3).toISOString(), at: now() })
  console.log(`[admin] signed in from ${ip}`)
  return { token, user: CFG.adminUser }
}))
app.post('/api/admin/logout', admin(async req => { await db.update('meta', { id: 'adminsess:' + sha(req.get('x-admin-token')) }, { $set: { exp: now() } }); return { ok: true } }))

// Everything on the dashboard in one call: users, pool, money in and out, withdrawals, referrals, tasks and daily trends.
app.get('/api/admin/stats', admin(async req => {
  const days = Math.min(90, Math.max(7, Number(req.query.days) || 14))
  const [users, comps, wds, tasks, budget] = await Promise.all([db.find('users', {}), db.find('completions', {}), db.find('withdrawals', {}), db.find('tasks', {}), db.findOne('meta', { id: 'budget' })])
  const sum = (l, f) => l.reduce((s, x) => s + (Number(x[f]) || 0), 0)
  const day = iso => String(iso || '').slice(0, 10)
  const approved = comps.filter(c => c.status === 'approved')
  const by = st => wds.filter(w => w.status === st)
  const series = {}; for (let i = days - 1; i >= 0; i--) series[new Date(Date.now() - i * 864e5).toISOString().slice(0, 10)] = { users: 0, credited: 0, requested: 0, paid: 0 }
  const add = (d, k, v) => { if (series[d]) series[d][k] += v }
  users.forEach(u => { add(day(u.createdAt), 'users', 1); if (u.refPaidAt) add(day(u.refPaidAt), 'credited', CFG.refBonus) })
  approved.forEach(c => add(day(c.approvedAt || c.createdAt), 'credited', c.reward || 0))
  wds.forEach(w => { add(day(w.createdAt), 'requested', w.amount); if (w.status === 'paid') add(day(w.paidAt || w.updatedAt || w.createdAt), 'paid', w.amount) })
  const doneBy = {}; approved.forEach(c => { doneBy[c.userId] = (doneBy[c.userId] || 0) + 1 })
  const invited = users.filter(u => u.referredBy)
  const topRef = users.filter(u => u.refCount).sort((a, b) => (b.refPaidCount || 0) - (a.refPaidCount || 0) || b.refCount - a.refCount).slice(0, 10)
    .map(u => ({ tgId: u.tgId, name: u.name, username: u.username, invited: u.refCount, paid: u.refPaidCount || 0, earned: u.refEarned || 0 }))
  return {
    users: { total: users.length, today: users.filter(u => day(u.createdAt) === today()).length, joinedChannel: approved.filter(c => c.taskId === REQ.id).length, active: Object.keys(doneBy).length, banned: users.filter(u => u.banned).length },
    pool: { budget: CFG.budget, spent: budget?.spent || 0, left: Math.max(0, CFG.budget - (budget?.spent || 0)), balances: sum(users, 'balance') },
    withdrawals: { pending: by('pending').length, pendingAmount: sum(by('pending'), 'amount'), paid: by('paid').length, paidAmount: sum(by('paid'), 'amount'), declined: by('rejected').length, declinedAmount: sum(by('rejected'), 'amount'), avg: by('paid').length ? Math.round(sum(by('paid'), 'amount') / by('paid').length) : 0 },
    referrals: { invited: invited.length, paid: invited.filter(u => u.refPaid).length, waiting: invited.filter(u => !u.refPaid).length, bonusPaid: sum(users, 'refEarned'), bonus: CFG.refBonus, minTasks: CFG.refMinTasks, top: topRef },
    proofs: comps.filter(c => c.status === 'pending').length,
    tasks: tasks.map(t => ({ id: t.id, title: t.title, type: t.type, reward: t.reward, active: t.active, done: approved.filter(c => c.taskId === t.id).length, paidOut: sum(approved.filter(c => c.taskId === t.id), 'reward') })).sort((a, b) => b.done - a.done),
    daily: Object.entries(series).map(([date, v]) => ({ date, ...v })),
    config: { minWithdraw: CFG.minWithdraw, dailyCap: CFG.dailyCap, channel: REQ.chat },
  }
}))

app.get('/api/admin/tasks', admin(async () => {
  const tasks = await db.find('tasks', {}, { sort: { sort: 1 } })
  for (const t of tasks) t.done = await db.count('completions', { taskId: t.id, status: 'approved' })
  return tasks
}))
const taskFields = b => {
  const t = {}
  for (const k of ['title', 'brand', 'url', 'chat', 'proofHint']) if (b[k] !== undefined) t[k] = String(b[k]).trim().slice(0, 300)
  if (b.type !== undefined) { if (!['telegram', 'visit', 'proof'].includes(b.type)) throw new UserError('Type must be telegram, visit or proof'); t.type = b.type }
  for (const k of ['reward', 'maxCompletions', 'sort']) if (b[k] !== undefined && b[k] !== '') t[k] = Math.max(0, Math.floor(Number(b[k]) || 0))
  if (b.active !== undefined) t.active = !!b.active
  return t
}
app.post('/api/admin/tasks', admin(async req => {
  const t = { id: uid('T'), active: true, sort: 100, maxCompletions: 0, createdAt: now(), ...taskFields(req.body || {}) }
  if (!t.title || !t.type || !t.reward) throw new UserError('Title, type and reward are required')
  if (t.type === 'telegram' && !t.chat) throw new UserError('Telegram tasks need the group or channel username, like @merrydrop')
  await db.insert('tasks', t); return t
}))
app.patch('/api/admin/tasks/:id', admin(async req => db.update('tasks', { id: req.params.id }, { $set: taskFields(req.body || {}) })))

app.get('/api/admin/proofs', admin(async req => {
  const list = await db.find('completions', { status: req.query.status || 'pending' }, { sort: { submittedAt: 1 }, limit: 200 })
  const tasks = Object.fromEntries((await db.find('tasks', {})).map(t => [t.id, t]))
  for (const c of list) { const u = await db.findOne('users', { tgId: c.userId }); c.user = u && { name: u.name, username: u.username }; c.task = tasks[c.taskId]?.title }
  return list
}))
app.post('/api/admin/proofs/:id/:action', admin(async req => {
  const { id, action } = req.params
  if (action === 'approve') {
    const c = await db.updateIf('completions', { id, status: 'pending' }, { $set: { status: 'approved', approvedAt: now() } })
    if (!c) throw new UserError('Already handled')
    try { await credit(c.userId, c.reward, `proof ${c.taskId}`, { skipCap: true }) } catch (e) { await db.update('completions', { id }, { $set: { status: 'pending' } }); throw e }
    await onTaskApproved(c.userId)
    tgSend(c.userId, `Your task was approved. +₦${c.reward} added to your MerryDrop balance.`)
    return c
  }
  if (action === 'reject') {
    const note = String(req.body?.note || 'Proof could not be verified.').slice(0, 200)
    const c = await db.updateIf('completions', { id, status: 'pending' }, { $set: { status: 'rejected', note, rejectedAt: now() } })
    if (!c) throw new UserError('Already handled')
    tgSend(c.userId, `A task submission was not approved: ${note} You can try again in the app.`)
    return c
  }
  throw new UserError('Unknown action')
}))

app.get('/api/admin/withdrawals', admin(async req => db.find('withdrawals', { status: req.query.status || 'pending' }, { sort: { createdAt: 1 }, limit: 300 })))
app.post('/api/admin/withdrawals/:id/:action', admin(async req => {
  const { id, action } = req.params
  if (action === 'paid') {
    const w = await db.updateIf('withdrawals', { id, status: 'pending' }, { $set: { status: 'paid', paidAt: now(), ref: String(req.body?.ref || '').slice(0, 80) } })
    if (!w) throw new UserError('Already handled')
    tgSend(w.tgId, `Your withdrawal of ₦${w.amount.toLocaleString()} has been sent to ${w.bank} (${w.accountNumber}). Merry Christmas!`)
    return w
  }
  if (action === 'reject') {
    const note = String(req.body?.note || 'Withdrawal could not be processed.').slice(0, 200)
    const w = await db.updateIf('withdrawals', { id, status: 'pending' }, { $set: { status: 'rejected', note, rejectedAt: now() } })
    if (!w) throw new UserError('Already handled')
    await db.update('users', { tgId: w.tgId }, { $inc: { balance: w.amount } })   // money goes back to their balance
    tgSend(w.tgId, `Your withdrawal of ₦${w.amount.toLocaleString()} was not processed: ${note} The amount is back in your balance.`)
    return w
  }
  throw new UserError('Unknown action')
}))

app.get('/api/admin/users', admin(async req => {
  const q = String(req.query.q || '').trim().replace(/^@/, '')
  if (!q) return db.find('users', {}, { sort: { earned: -1 }, limit: 50 })
  const byId = Number(q) ? await db.find('users', { tgId: Number(q) }) : []
  return byId.length ? byId : db.find('users', { username: q }, { limit: 20 })
}))
// Referral list: who invited whom, how many tasks the friend has done, and whether the bonus has been paid.
app.get('/api/admin/referrals', admin(async req => {
  const paid = req.query.status === 'paid'
  const [users, comps] = await Promise.all([db.find('users', {}), db.find('completions', { status: 'approved' })])
  const by = Object.fromEntries(users.map(u => [u.tgId, u])); const done = {}; comps.forEach(c => { done[c.userId] = (done[c.userId] || 0) + 1 })
  return users.filter(u => u.referredBy && !!u.refPaid === paid).sort((a, b) => String(b.refPaidAt || b.createdAt).localeCompare(String(a.refPaidAt || a.createdAt))).slice(0, 300)
    .map(u => { const r = by[u.referredBy]; return { tgId: u.tgId, name: u.name, username: u.username, createdAt: u.createdAt, paidAt: u.refPaidAt || null, tasksDone: done[u.tgId] || 0, need: CFG.refMinTasks, referrer: r ? { tgId: r.tgId, name: r.name, username: r.username } : null } })
}))
app.post('/api/admin/users/:tgId/:action', admin(async req => {
  const banned = req.params.action === 'ban'
  if (!['ban', 'unban'].includes(req.params.action)) throw new UserError('Unknown action')
  return db.update('users', { tgId: Number(req.params.tgId) }, { $set: { banned } })
}))

app.get('/admin', (req, res) => res.sendFile(path.join(ROOT, 'public', 'admin.html')))
app.listen(CFG.port, () => { console.log(`[merrydrop] on http://localhost:${CFG.port}${CFG.dev ? ' (DEV mode)' : ''}`); botLoop() })
