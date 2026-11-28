// Tiny data layer: MongoDB in production (MONGODB_URI), a JSON file for local testing.
// Only the query features the app uses: equality, $in, $ne, $gte on top-level fields; updates with $set and $inc.
import fs from 'node:fs'
import path from 'node:path'

const COLS = ['users', 'tasks', 'completions', 'withdrawals', 'meta']

function match(doc, q = {}) {
  return Object.entries(q).every(([k, v]) => {
    const d = doc[k]
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) return v.$in.includes(d)
      if ('$ne' in v) return d !== v.$ne
      if ('$gte' in v) return d >= v.$gte
      if ('$lte' in v) return d <= v.$lte
    }
    return d === v
  })
}
function apply(doc, u) {
  for (const [k, v] of Object.entries(u.$set || {})) doc[k] = v
  for (const [k, v] of Object.entries(u.$inc || {})) doc[k] = (doc[k] || 0) + v
  return doc
}

class FileStore {
  constructor(file) { this.file = file; this.db = Object.fromEntries(COLS.map(c => [c, []])) }
  async init() {
    if (fs.existsSync(this.file)) Object.assign(this.db, JSON.parse(fs.readFileSync(this.file, 'utf8')))
    console.log('[store] using JSON file', this.file)
  }
  save() { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.db)) }
  async find(c, q, { sort, limit } = {}) {
    let r = this.db[c].filter(d => match(d, q))
    if (sort) { const [[k, dir]] = Object.entries(sort); r = r.sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * dir) }
    return structuredClone(limit ? r.slice(0, limit) : r)
  }
  async findOne(c, q) { const d = this.db[c].find(x => match(x, q)); return d ? structuredClone(d) : null }
  async count(c, q) { return this.db[c].filter(d => match(d, q)).length }
  async insert(c, doc) { this.db[c].push(structuredClone(doc)); this.save(); return doc }
  async update(c, q, u) { const d = this.db[c].find(x => match(x, q)); if (!d) return null; apply(d, u); this.save(); return structuredClone(d) }
  // Update only if the filter still matches (used for "spend" and status changes so they can't run twice)
  async updateIf(c, q, u) { return this.update(c, q, u) }
  async sum(c, q, field) { return this.db[c].filter(d => match(d, q)).reduce((s, d) => s + (d[field] || 0), 0) }
}

class MongoStore {
  constructor(uri, name) { this.uri = uri; this.name = name }
  async init() {
    const { MongoClient } = await import('mongodb')
    this.client = new MongoClient(this.uri); await this.client.connect(); this.db = this.client.db(this.name)
    await this.db.collection('users').createIndex({ tgId: 1 }, { unique: true })
    await this.db.collection('completions').createIndex({ userId: 1, taskId: 1 }, { unique: true })
    await this.db.collection('tasks').createIndex({ id: 1 }, { unique: true })
    await this.db.collection('withdrawals').createIndex({ id: 1 }, { unique: true })
    console.log('[store] using MongoDB', this.name)
  }
  col(c) { return this.db.collection(c) }
  strip(d) { if (d) delete d._id; return d }
  async find(c, q, { sort, limit } = {}) { let cur = this.col(c).find(q); if (sort) cur = cur.sort(sort); if (limit) cur = cur.limit(limit); return (await cur.toArray()).map(d => this.strip(d)) }
  async findOne(c, q) { return this.strip(await this.col(c).findOne(q)) }
  async count(c, q) { return this.col(c).countDocuments(q) }
  async insert(c, doc) { await this.col(c).insertOne({ ...doc }); return doc }
  async update(c, q, u) { return this.strip(await this.col(c).findOneAndUpdate(q, u, { returnDocument: 'after' })) }
  async updateIf(c, q, u) { return this.update(c, q, u) }
  async sum(c, q, field) { const [r] = await this.col(c).aggregate([{ $match: q }, { $group: { _id: null, t: { $sum: `$${field}` } } }]).toArray(); return r ? r.t : 0 }
}

export async function openStore() {
  const s = process.env.MONGODB_URI
    ? new MongoStore(process.env.MONGODB_URI, process.env.MONGODB_DB || 'merrydrop')
    : new FileStore(path.join(process.env.DATA_DIR || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'data'), 'merrydrop.json'))
  await s.init()
  return s
}
