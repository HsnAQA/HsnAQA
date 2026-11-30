// Builds stats.svg, the statistics dashboard of the profile README.
// Data comes from the GitHub GraphQL and REST APIs: every commit I authored
// on the default branch of my own repositories, the contribution calendar,
// languages, pull requests and GitHub Actions runs.
// Usage: GITHUB_TOKEN=... node scripts/build-stats.js <output dir> [login]
// STATS_CACHE=<file> saves the fetched data once and reuses it, for layout work.
// A token that can read private repositories adds them as one combined row,
// without naming them. Times are shown in UTC+3.
const fs = require('fs')
const os = require('os')
const { execFileSync } = require('child_process')
const path = require('path')

const out = process.argv[2] || '.'
const login = process.argv[3] || 'HsnAQA'
const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error('GITHUB_TOKEN is required')
  process.exit(1)
}

const TZ = 3 * 3600 * 1000
const DAY = 86400000
const NOW = Date.now()
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// ---------- API ----------

async function gql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-stats' },
    body: JSON.stringify({ query, variables }),
  })
  const body = await res.json()
  if (!res.ok || body.errors) throw new Error(JSON.stringify(body.errors || body))
  return body.data
}

async function rest(url) {
  const res = await fetch(`https://api.github.com/${url}`, {
    headers: { Authorization: `bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'profile-stats' },
  })
  if (!res.ok) return null
  return res.json()
}

const USER_QUERY = `query($login: String!, $cursor: String) {
  user(login: $login) {
    id createdAt
    contributionsCollection {
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
    }
    repositories(first: 50, after: $cursor, ownerAffiliations: OWNER, orderBy: {field: PUSHED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name isPrivate isFork
        primaryLanguage { name }
        languages(first: 10, orderBy: {field: SIZE, direction: DESC}) { edges { size node { name } } }
        pullRequests { totalCount }
        defaultBranchRef { name }
      }
    }
  }
}`

const HISTORY_QUERY = `query($owner: String!, $name: String!, $author: ID!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit {
      history(first: 100, after: $cursor, author: {id: $author}) {
        pageInfo { hasNextPage endCursor }
        nodes { oid committedDate additions deletions messageHeadline }
      }
    } } }
  }
}`

async function collect() {
  let user = null
  const repos = []
  let cursor = null
  do {
    const data = await gql(USER_QUERY, { login, cursor })
    user = user || data.user
    repos.push(...data.user.repositories.nodes)
    cursor = data.user.repositories.pageInfo.hasNextPage ? data.user.repositories.pageInfo.endCursor : null
  } while (cursor)

  const own = repos.filter(r => !r.isFork && r.defaultBranchRef)
  for (const repo of own) {
    repo.commits = []
    let c = null
    do {
      const data = await gql(HISTORY_QUERY, { owner: login, name: repo.name, author: user.id, cursor: c })
      const h = data.repository.defaultBranchRef.target.history
      repo.commits.push(...h.nodes)
      c = h.pageInfo.hasNextPage ? h.pageInfo.endCursor : null
    } while (c)

    countLines(repo)

    repo.runs = []
    for (let page = 1; page <= 5; page++) {
      const data = await rest(`repos/${login}/${repo.name}/actions/runs?per_page=100&page=${page}`)
      if (!data || !data.workflow_runs.length) break
      repo.runs.push(...data.workflow_runs)
      if (data.workflow_runs.length < 100) break
    }
  }
  return { user, repos: own }
}

// Lines from git itself, so lock files and generated output do not inflate
// the totals. Falls back to the API numbers when a clone is not possible.
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|Cargo\.lock|composer\.lock|go\.sum)$|(^|\/)(node_modules|dist|build|out|\.next|coverage|vendor)\/|\.min\.(js|css)$|\.map$/
function countLines(repo) {
  if (!repo.commits.length) return
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-'))
  try {
    const url = `https://x-access-token:${token}@github.com/${login}/${repo.name}.git`
    execFileSync('git', ['clone', '--quiet', '--bare', '--single-branch', url, dir], { stdio: 'ignore', timeout: 300000 })
    const log = execFileSync('git', ['-C', dir, 'log', '--numstat', '--format=@%H', '--no-renames'], { maxBuffer: 1 << 28 }).toString()
    const mine = new Map(repo.commits.map(c => [c.oid, c]))
    let current = null
    for (const line of log.split(/\r?\n/)) {
      if (line.startsWith('@')) {
        current = mine.get(line.slice(1)) || null
        if (current) current.additions = current.deletions = 0
      } else if (current && line) {
        const [a, d, file] = line.split('\t')
        if (a === '-' || NOISE.test(file)) continue
        current.additions += Number(a)
        current.deletions += Number(d)
      }
    }
  } catch {
    // keep the API numbers
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ---------- analysis ----------

const local = iso => new Date(new Date(iso).getTime() + TZ)
const dayKey = d => d.toISOString().slice(0, 10)
const fmtDay = key => `${Number(key.slice(8, 10))} ${MONTHS[Number(key.slice(5, 7)) - 1]}`
const compact = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))
const sum = a => a.reduce((x, y) => x + y, 0)
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`

const CATEGORIES = [
  ['Feature', /^(feat|add|implement|create|introduce|build|support|new|enable|allow|show|restore)\b/i],
  ['Fix', /^(fix|bug|hotfix|resolve|correct|repair|patch|prevent|handle)\b|\bfix(es|ed)?\b/i],
  ['Documentation', /^(docs?|readme|document|write|explain|comment)\b|\breadme\b/i],
  ['Refactor', /^(refactor|restructure|rework|simplify|clean|rename|move|extract|split|reorganize|tidy)\b/i],
  ['Test', /^(tests?|spec|cover)\b|\b(tests?|vitest|jest|pytest)\b/i],
]
const TYPES = { release: 'Maintenance', merge: 'Maintenance', security: 'Fix', feat: 'Feature', fix: 'Fix', docs: 'Documentation', doc: 'Documentation', refactor: 'Refactor', perf: 'Refactor', style: 'Refactor', test: 'Test', tests: 'Test', chore: 'Maintenance', ci: 'Maintenance', build: 'Maintenance' }
const categorize = msg => {
  let m = msg.trim()
  const conv = m.match(/^([\w-]+)(\([^)]*\))?!?:\s*(.*)$/)
  if (conv) {
    if (TYPES[conv[1].toLowerCase()]) return TYPES[conv[1].toLowerCase()]
    m = conv[3]
  }
  for (const [name, re] of CATEGORIES) if (re.test(m)) return name
  return /^(merge|release|bump|update|upgrade|deps?|security|version|v?\d+\.\d+|first commit|initial commit)/i.test(m) ? 'Maintenance' : 'Other'
}

function analyze({ user, repos }) {
  const commits = repos.flatMap(r => r.commits.map(c => ({ ...c, repo: r })))
  const days = user.contributionsCollection.contributionCalendar.weeks.flatMap(w => w.contributionDays)

  // headline
  const added = commits.reduce((a, c) => a + c.additions, 0)
  const deleted = commits.reduce((a, c) => a + c.deletions, 0)
  const created = new Date(user.createdAt)
  let months = (new Date(NOW).getUTCFullYear() - created.getUTCFullYear()) * 12 + new Date(NOW).getUTCMonth() - created.getUTCMonth()
  if (new Date(NOW).getUTCDate() < created.getUTCDate()) months--
  const age = `${Math.floor(months / 12)}y ${months % 12}m`

  // last 30 days vs the 30 before
  const today = dayKey(local(new Date(NOW).toISOString()))
  const daily = new Map()
  for (const c of commits) {
    const k = dayKey(local(c.committedDate))
    daily.set(k, (daily.get(k) || 0) + 1)
  }
  const series = (from, n) => Array.from({ length: n }, (_, i) => daily.get(dayKey(new Date(Date.parse(today) - (from + n - 1 - i) * DAY))) || 0)
  const last30 = series(0, 30)
  const prior30 = series(30, 30)

  const change = (a, b) => (b === 0 ? null : Math.round(((a - b) / b) * 100))
  const activeDays = a => a.filter(v => v > 0).length

  // languages, by bytes in my repositories
  const langs = new Map()
  for (const r of repos) for (const e of r.languages.edges) langs.set(e.node.name, (langs.get(e.node.name) || 0) + e.size)
  const langTotal = sum([...langs.values()]) || 1
  const langSorted = [...langs.entries()].sort((a, b) => b[1] - a[1])
  const langTop = langSorted.slice(0, 5).map(([name, size]) => ({ name, share: size / langTotal }))
  const rest = 1 - sum(langTop.map(l => l.share))
  if (langSorted.length > 5 && rest > 0.001) langTop.push({ name: 'Other', share: rest })

  // categories, overall and per month for the last 12 months
  const cats = new Map(['Feature', 'Fix', 'Documentation', 'Maintenance', 'Refactor', 'Test', 'Other'].map(n => [n, 0]))
  const monthKeys = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(new Date(today).getUTCFullYear(), new Date(today).getUTCMonth() - 11 + i, 1))
    return d.toISOString().slice(0, 7)
  })
  const monthly = new Map(monthKeys.map(k => [k, new Map()]))
  for (const c of commits) {
    const cat = categorize(c.messageHeadline)
    cats.set(cat, cats.get(cat) + 1)
    const mk = dayKey(local(c.committedDate)).slice(0, 7)
    if (monthly.has(mk)) monthly.get(mk).set(cat, (monthly.get(mk).get(cat) || 0) + 1)
  }

  // GitHub Actions
  const runs = repos.flatMap(r => r.runs)
  const done = runs.filter(r => r.status === 'completed')
  const ci = {
    ok: done.filter(r => r.conclusion === 'success').length,
    failed: done.filter(r => ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion)).length,
    skipped: done.filter(r => ['skipped', 'cancelled', 'neutral'].includes(r.conclusion)).length,
  }
  const durations = done.map(r => (Date.parse(r.updated_at) - Date.parse(r.run_started_at || r.created_at)) / 1000).filter(s => s >= 0).sort((a, b) => a - b)
  ci.median = durations.length ? Math.round(durations[Math.floor(durations.length / 2)]) : 0
  ci.rate = ci.ok + ci.failed ? (ci.ok / (ci.ok + ci.failed)) * 100 : 0
  const latest = done.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0]
  ci.latest = latest ? { ok: latest.conclusion === 'success', day: fmtDay(dayKey(local(latest.updated_at))) } : null

  // repositories table
  const lastOf = r => r.commits.reduce((m, c) => (c.committedDate > m ? c.committedDate : m), '')
  const rowOf = (name, list, lang) => {
    const last = list.map(lastOf).sort().pop() || ''
    return {
      name,
      active: last && NOW - Date.parse(last) < 30 * DAY,
      lang,
      commits: sum(list.map(r => r.commits.length)),
      lines: sum(list.map(r => sum(r.commits.map(c => c.additions)))),
      prs: sum(list.map(r => r.pullRequests.totalCount)),
      last: last ? fmtDay(dayKey(local(last))) : '-',
      lastIso: last,
    }
  }
  const pub = repos.filter(r => !r.isPrivate && r.commits.length)
  const priv = repos.filter(r => r.isPrivate && r.commits.length)
  const rows = pub.map(r => rowOf(r.name, [r], r.primaryLanguage ? r.primaryLanguage.name : '-'))
  if (priv.length) rows.push({ ...rowOf(`Private (${priv.length})`, priv, 'Multiple'), private: true })
  rows.sort((a, b) => (b.lastIso > a.lastIso ? 1 : -1))

  // records
  let longest = { n: 0 }
  let run = 0
  days.forEach((d, i) => {
    run = d.contributionCount > 0 ? run + 1 : 0
    if (run > longest.n) longest = { n: run, from: days[i - run + 1].date, to: d.date }
  })
  let i = days.length - 1
  if (i >= 0 && days[i].contributionCount === 0) i--
  let current = 0
  for (; i >= 0 && days[i].contributionCount > 0; i--) current++
  const currentFrom = current ? days[i + 1].date : null

  const top = m => [...m.entries()].sort((a, b) => b[1] - a[1])[0] || ['', 0]
  const byMonth = new Map()
  const byWeekday = new Map()
  const byHour = new Map()
  for (const c of commits) {
    const d = local(c.committedDate)
    const mk = dayKey(d).slice(0, 7)
    byMonth.set(mk, (byMonth.get(mk) || 0) + 1)
    byWeekday.set(d.getUTCDay(), (byWeekday.get(d.getUTCDay()) || 0) + 1)
    byHour.set(d.getUTCHours(), (byHour.get(d.getUTCHours()) || 0) + 1)
  }
  const [busyDay, busyDayN] = top(daily)
  const [busyMonth, busyMonthN] = top(byMonth)
  const [weekday, weekdayN] = top(byWeekday)
  const [hour] = top(byHour)

  return {
    total: commits.length,
    weeks: user.contributionsCollection.contributionCalendar.weeks.slice(-52).map(w => w.contributionDays.reduce((a, d) => a + d.contributionCount, 0)),
    contributions: user.contributionsCollection.contributionCalendar.totalContributions,
    added,
    deleted,
    age,
    joined: `${MONTHS[created.getUTCMonth()]} ${created.getUTCFullYear()}`,
    c30: sum(last30),
    c30change: change(sum(last30), sum(prior30)),
    a30: activeDays(last30),
    a30change: change(activeDays(last30), activeDays(prior30)),
    last30,
    prior30,
    today,
    langTop,
    langBytes: langTotal,
    repoCount: repos.length,
    publicCount: repos.filter(r => !r.isPrivate).length,
    privateCount: repos.filter(r => r.isPrivate).length,
    cats: [...cats.entries()].sort((a, b) => b[1] - a[1]),
    monthKeys,
    monthly,
    ci,
    rows: rows.slice(0, 6),
    records: {
      current,
      currentFrom: currentFrom ? fmtDay(currentFrom) : '-',
      longest: longest.n,
      longestRange: longest.n ? `${fmtDay(longest.from)} - ${fmtDay(longest.to)}` : '-',
      busyDay: busyDayN,
      busyDayOn: busyDay ? `${fmtDay(busyDay)} ${busyDay.slice(0, 4)}` : '-',
      busyMonth: busyMonthN,
      busyMonthOn: busyMonth ? `${MONTHS[Number(busyMonth.slice(5)) - 1]} ${busyMonth.slice(0, 4)}` : '-',
      weekday: commits.length ? WEEKDAYS[weekday] : '-',
      weekdayShare: commits.length ? Math.round((weekdayN / commits.length) * 100) : 0,
      hour: `${String(hour).padStart(2, '0')}:00`,
    },
  }
}

// ---------- rendering ----------

const MONO = "'Cascadia Mono','Consolas','DejaVu Sans Mono','Menlo','Courier New',monospace"
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const SHADES = ['#00ff41', '#00b8a9', '#7cf29c', '#f2c14e', '#4ea8de', '#5d8268']

// The six headline tiles, strongest real values only.
function heroes(s) {
  const list = [
    [compact(s.added), ['lines of code', 'written']],
    [compact(s.total), ['commits', 'all time']],
    [compact(s.contributions), ['contributions', 'last year']],
    [compact(s.c30), ['commits', 'last 30 days']],
    [String(s.repoCount), ['repositories', s.privateCount ? `${s.privateCount} private` : 'public']],
    [s.age, ['on GitHub', 'since ' + s.joined]],
  ]
  // A numeric tile that would look weak gives way to a stronger real value.
  const spare = [
    [String(s.records.busyDay), ['commits in one day', s.records.busyDayOn]],
    [compact(s.deleted), ['lines', 'removed']],
  ]
  return list.map((t, i) => (i < 5 && Number(t[0]) < 10 && spare.length ? spare.shift() : t))
}

function render(s) {
  const W = 900
  const H = 330
  let o = ''

  o += `<text class="title" x="24" y="44">SYSTEM TELEMETRY // ${esc(login.toUpperCase())}<tspan class="cursor"> _</tspan></text>`
  o += `<text class="kicker" x="24" y="68">&gt; Live development metrics, updated daily</text>`
  const updated = local(new Date(NOW).toISOString())
  o += `<text class="axis" x="${W - 24}" y="44" text-anchor="end">last sync</text>`
  o += `<text class="kicker" x="${W - 24}" y="68" text-anchor="end">${fmtDay(dayKey(updated))} ${updated.getUTCFullYear()}</text>`

  // hero tiles
  const tw = 134
  heroes(s).forEach(([value, label], i) => {
    const x = 24 + i * (tw + 9)
    o += `<rect class="tile" x="${x}" y="88" width="${tw}" height="92" rx="10"/>`
    o += `<text class="big" x="${x + tw / 2}" y="134" text-anchor="middle">${esc(value)}</text>`
    label.forEach((t, k) => (o += `<text class="${k ? 'axis' : 'label'}" x="${x + tw / 2}" y="${158 + k * 14}" text-anchor="middle">${esc(t)}</text>`))
  })

  // languages bar
  o += `<text class="head" x="24" y="214">&gt; top languages</text>`
  let x = 24
  const bw = 400
  s.langTop.forEach((l, i) => {
    const w = l.share * bw
    o += `<rect x="${x.toFixed(1)}" y="226" width="${Math.max(1, w - 2).toFixed(1)}" height="10" rx="2" fill="${SHADES[i]}"/>`
    x += w
  })
  s.langTop.forEach((l, i) => {
    const col = i % 2
    const row = Math.floor(i / 2)
    const lx = 24 + col * 205
    const ly = 260 + row * 20
    const name = l.name.length > 16 ? l.name.slice(0, 15) + '.' : l.name
    o += `<circle cx="${lx + 4}" cy="${ly - 4}" r="4" fill="${SHADES[i]}"/><text class="label" x="${lx + 14}" y="${ly}">${esc(name)}</text><text class="value" x="${lx + 190}" y="${ly}" text-anchor="end">${(l.share * 100).toFixed(1)}%</text>`
  })

  // 52 week activity strip
  const gx = 470
  o += `<text class="head" x="${gx}" y="214">&gt; activity, last 52 weeks</text>`
  o += `<text class="axis" x="${W - 24}" y="214" text-anchor="end">peak ${Math.max(...s.weeks)} a week</text>`
  const peak = Math.max(1, ...s.weeks)
  const step = (W - 24 - gx) / s.weeks.length
  const base = 306
  const gh = 74
  s.weeks.forEach((v, i) => {
    const h = v ? Math.max(3, (v / peak) * gh) : 2
    o += `<rect class="${v ? 'bar' : 'track'}" x="${(gx + i * step).toFixed(1)}" y="${(base - h).toFixed(1)}" width="${(step - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="1.5"/>`
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" data-scope="${s.privateCount ? 'full' : 'public'}" aria-label="GitHub statistics for ${esc(login)}">
<style>
text { font-family: ${MONO}; fill: #c9f5d4; }
.title { fill: #00ff41; font-size: 26px; font-weight: 700; letter-spacing: 2px; }
.cursor { animation: blink 1.1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }
.kicker { fill: #00ff41; font-size: 13px; opacity: .8; }
.tile { fill: #0a110c; stroke: #1d3a25; }
.big { fill: #e8fff0; font-size: 30px; font-weight: 700; }
.label { fill: #7fa98a; font-size: 12px; }
.value { fill: #e8fff0; font-size: 12px; font-weight: 700; }
.head { fill: #00ff41; font-size: 13px; font-weight: 700; }
.axis { fill: #5d8268; font-size: 11px; }
.bar { fill: #00ff41; }
.track { fill: #14271a; }
</style>
<rect width="${W}" height="${H}" rx="14" fill="#050a06" stroke="#1d3a25"/>
${o}
</svg>
`
}

const cache = process.env.STATS_CACHE
const load = cache && fs.existsSync(cache) ? Promise.resolve(JSON.parse(fs.readFileSync(cache))) : collect().then(d => (cache && fs.writeFileSync(cache, JSON.stringify(d)), d))
load
  .then(data => {
    const svg = render(analyze(data))
    fs.mkdirSync(out, { recursive: true })
    fs.writeFileSync(path.join(out, 'stats.svg'), svg)
    console.log('wrote', path.join(out, 'stats.svg'))
  })
  .catch(err => {
    console.error(err.message)
    process.exit(1)
  })
