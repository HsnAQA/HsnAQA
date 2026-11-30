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
    contributions: user.contributionsCollection.contributionCalendar.totalContributions,
    added,
    deleted,
    age,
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
const SHADES = ['#00ff41', '#00b8a9', '#7cf29c', '#f2c14e', '#4ea8de', '#9d8df1']
const CAT_COLOR = { Feature: '#00ff41', Fix: '#4ea8de', Documentation: '#00b8a9', Maintenance: '#d4e157', Refactor: '#f2a541', Test: '#9d8df1', Other: '#4f6355' }

const panel = (x, y, w, h, title, sub) =>
  `<rect class="panel" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>` +
  (title ? `<text class="ptitle" x="${x + 18}" y="${y + 28}">${esc(title)}</text>` : '') +
  (sub ? `<text class="psub" x="${x + 18}" y="${y + 46}">${esc(sub)}</text>` : '')

const badge = (x, y, pct) => {
  if (pct === null) return `<rect class="pill" x="${x - 46}" y="${y}" width="46" height="20" rx="10"/><text class="pilltext" x="${x - 23}" y="${y + 14}" text-anchor="middle">new</text>`
  const up = pct >= 0
  const label = `${up ? '+' : ''}${pct}%`
  const w = 18 + label.length * 7.4
  return `<rect class="${up ? 'pill' : 'pill down'}" x="${x - w}" y="${y}" width="${w}" height="20" rx="10"/><text class="${up ? 'pilltext' : 'pilltext down'}" x="${x - w / 2}" y="${y + 14}" text-anchor="middle">${up ? '&#8593;' : '&#8595;'} ${label}</text>`
}

function smooth(points) {
  let d = `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] || points[i]
    const p1 = points[i]
    const p2 = points[i + 1]
    const p3 = points[i + 2] || p2
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    d += ` C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`
  }
  return d
}

function niceMax(v) {
  if (v <= 5) return 5
  const step = Math.pow(10, Math.floor(Math.log10(v)))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step >= v) return m * step
  return 10 * step
}

function render(s) {
  const W = 900
  let o = ''

  // header
  o += `<text class="title" x="14" y="38">SYSTEM TELEMETRY // ${esc(login.toUpperCase())}<tspan class="cursor"> _</tspan></text>`
  o += `<text class="kicker" x="14" y="60">&gt; Live development metrics, updated daily</text>`
  o += `<text class="mid" x="${W - 14}" y="38" text-anchor="end">${esc(s.contributions)} contributions</text>`
  o += `<text class="psub" x="${W - 14}" y="60" text-anchor="end">last year  |  ${s.publicCount} public, ${s.privateCount} private repositories</text>`

  // row 1: headline numbers
  let y = 74
  o += panel(12, y, 430, 88)
  const head = [['Total commits', compact(s.total)], ['Lines added', compact(s.added)], ['Lines deleted', compact(s.deleted)], ['Account age', s.age]]
  head.forEach(([label, value], i) => {
    const x = 12 + 18 + i * 104
    if (i) o += `<line class="sep" x1="${x - 10}" y1="${y + 18}" x2="${x - 10}" y2="${y + 70}"/>`
    o += `<text class="small" x="${x}" y="${y + 30}">${label}</text><text class="big" x="${x}" y="${y + 66}">${esc(value)}</text>`
  })
  const mini = (x, label, value, pct) => {
    o += panel(x, y, 213, 88)
    o += `<text class="label" x="${x + 18}" y="${y + 30}">${label}</text><text class="small" x="${x + 195}" y="${y + 30}" text-anchor="end">last 30 days</text>`
    o += `<text class="big" x="${x + 18}" y="${y + 68}">${esc(value)}</text>` + badge(x + 195, y + 52, pct)
  }
  mini(452, 'Commits', s.c30, s.c30change)
  mini(675, 'Active days', s.a30, s.a30change)

  // row 2: commit activity and languages
  y = 174
  o += panel(12, y, 560, 250, 'Commit activity', 'Daily commits over the last 30 days')
  o += `<circle class="dot" cx="345" cy="${y + 24}" r="4"/><text class="small" x="354" y="${y + 28}">Last 30 days</text>`
  o += `<line class="prior" x1="446" y1="${y + 24}" x2="466" y2="${y + 24}"/><text class="small" x="472" y="${y + 28}">Prior 30 days</text>`
  const gx = 52
  const gw = 500
  const gy = y + 70
  const gh = 140
  const max = niceMax(Math.max(...s.last30, ...s.prior30, 1))
  for (let k = 0; k <= 3; k++) {
    const yy = gy + gh - (k / 3) * gh
    o += `<line class="grid" x1="${gx}" y1="${yy}" x2="${gx + gw}" y2="${yy}"/><text class="axis" x="${gx - 8}" y="${yy + 4}" text-anchor="end">${Math.round((k / 3) * max)}</text>`
  }
  const pts = a => a.map((v, i) => [gx + (i / 29) * gw, gy + gh - (v / max) * gh])
  const lp = pts(s.last30)
  o += `<path class="area" d="${smooth(lp)} L${gx + gw},${gy + gh} L${gx},${gy + gh} Z"/>`
  o += `<path class="prior" fill="none" d="${smooth(pts(s.prior30))}"/>`
  o += `<path class="line" fill="none" d="${smooth(lp)}"/>`
  const peak = s.last30.indexOf(Math.max(...s.last30))
  if (s.last30[peak] > 0) {
    const [px, py] = lp[peak]
    const day = new Date(Date.parse(s.today) - (29 - peak) * DAY).toISOString().slice(0, 10)
    const bx = Math.min(px + 12, gx + gw - 120)
    o += `<line class="peakline" x1="${px}" y1="${gy}" x2="${px}" y2="${gy + gh}"/><circle class="peak" cx="${px}" cy="${py}" r="5"/>`
    o += `<rect class="tip" x="${bx}" y="${gy - 4}" width="116" height="40" rx="6"/><text class="small" x="${bx + 10}" y="${gy + 12}">${fmtDay(day)}</text><text class="tipv" x="${bx + 10}" y="${gy + 29}">${plural(s.last30[peak], 'commit')}</text>`
  }
  ;[0, 7, 14, 21, 29].forEach(i => {
    const day = new Date(Date.parse(s.today) - (29 - i) * DAY).toISOString().slice(0, 10)
    o += `<text class="axis" x="${gx + (i / 29) * gw}" y="${gy + gh + 20}" text-anchor="middle">${i === 29 ? 'Today' : fmtDay(day)}</text>`
  })

  o += panel(584, y, 304, 250, 'Language distribution', `${(s.langBytes / 1048576).toFixed(1)} MB of code in ${s.repoCount} repositories`)
  const cx = 660
  const cy = y + 150
  const r = 52
  const circ = 2 * Math.PI * r
  let acc = 0
  s.langTop.forEach((l, i) => {
    const len = l.share * circ
    o += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${SHADES[i]}" stroke-width="18" stroke-dasharray="${Math.max(0, len - 2).toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-acc).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>`
    acc += len
    const ly = y + 92 + i * 24
    o += `<circle cx="742" cy="${ly - 4}" r="5" fill="${SHADES[i]}"/><text class="label" x="754" y="${ly}">${esc(l.name.length > 13 ? l.name.slice(0, 12) + '.' : l.name)}</text><text class="small" x="872" y="${ly}" text-anchor="end">${Math.round(l.share * 100)}%</text>`
  })
  if (s.langTop[0]) {
    o += `<text class="small" x="${cx}" y="${cy - 6}" text-anchor="middle">${esc(s.langTop[0].name.split(' ')[0])}</text><text class="mid" x="${cx}" y="${cy + 16}" text-anchor="middle">${Math.round(s.langTop[0].share * 100)}%</text>`
  }

  // row 3: categories and CI
  y = 436
  o += panel(12, y, 560, 250, 'Commit categories', 'Classified by commit message prefix and keywords')
  const totalCat = s.cats.reduce((a, [, n]) => a + n, 0) || 1
  s.cats.forEach(([name, n], i) => {
    const ly = y + 78 + i * 24
    o += `<rect x="30" y="${ly - 9}" width="9" height="9" rx="2" fill="${CAT_COLOR[name]}"/><text class="label strong" x="48" y="${ly}">${name}</text>`
    o += `<text class="label strong" x="196" y="${ly}" text-anchor="end">${n}</text><text class="small" x="240" y="${ly}" text-anchor="end">${Math.round((n / totalCat) * 100)}%</text>`
    o += `<rect x="48" y="${ly + 6}" width="${Math.max(4, (n / totalCat) * 192).toFixed(1)}" height="3" rx="1.5" fill="${CAT_COLOR[name]}"/>`
  })
  o += `<line class="sep" x1="258" y1="${y + 64}" x2="258" y2="${y + 230}"/>`
  const bx0 = 300
  const bw = 248
  const by = y + 208
  const bh = 130
  const monthTotals = s.monthKeys.map(k => sum([...s.monthly.get(k).values()]))
  const bmax = niceMax(Math.max(1, ...monthTotals))
  for (let k = 0; k <= 3; k++) {
    const yy = by - (k / 3) * bh
    o += `<line class="grid" x1="${bx0}" y1="${yy}" x2="${bx0 + bw}" y2="${yy}"/><text class="axis" x="${bx0 - 8}" y="${yy + 4}" text-anchor="end">${Math.round((k / 3) * bmax)}</text>`
  }
  s.monthKeys.forEach((k, i) => {
    const x = bx0 + 4 + i * (bw / 12)
    let top = by
    for (const [name] of s.cats) {
      const n = s.monthly.get(k).get(name) || 0
      if (!n) continue
      const h = (n / bmax) * bh
      top -= h
      o += `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="13" height="${Math.max(1, h - 1).toFixed(1)}" rx="1.5" fill="${CAT_COLOR[name]}"/>`
    }
    if (i % 2 === 0) o += `<text class="axis" x="${(x + 6.5).toFixed(1)}" y="${by + 18}" text-anchor="middle">${MONTHS[Number(k.slice(5)) - 1]}</text>`
  })

  o += panel(584, y, 304, 250, 'Continuous integration', 'GitHub Actions runs in my repositories')
  const rcx = 650
  const rcy = y + 112
  const rr = 40
  const rc = 2 * Math.PI * rr
  o += `<circle class="ringbg" cx="${rcx}" cy="${rcy}" r="${rr}" fill="none" stroke-width="9"/>`
  o += `<circle cx="${rcx}" cy="${rcy}" r="${rr}" fill="none" stroke="#00ff41" stroke-width="9" stroke-linecap="round" stroke-dasharray="${((s.ci.rate / 100) * rc).toFixed(2)} ${rc.toFixed(2)}" transform="rotate(-90 ${rcx} ${rcy})"/>`
  o += `<text class="mid" x="${rcx}" y="${rcy + 4}" text-anchor="middle">${s.ci.rate.toFixed(1)}%</text><text class="axis" x="${rcx}" y="${rcy + 20}" text-anchor="middle">success</text>`
  ;[['Succeeded', s.ci.ok, '#00ff41'], ['Failed', s.ci.failed, '#ff5c5c'], ['Skipped', s.ci.skipped, '#6b7d70'], ['Median time', `${s.ci.median}s`, null]].forEach(([label, v, color], i) => {
    const ly = y + 84 + i * 22
    if (color) o += `<circle cx="722" cy="${ly - 4}" r="4" fill="${color}"/>`
    o += `<text class="label" x="732" y="${ly}">${label}</text><text class="label strong" x="872" y="${ly}" text-anchor="end">${v}</text>`
  })
  o += `<line class="sep" x1="602" y1="${y + 182}" x2="870" y2="${y + 182}"/>`
  o += `<text class="small" x="602" y="${y + 206}">Latest run</text><text class="label" x="872" y="${y + 206}" text-anchor="end">${s.ci.latest ? `${s.ci.latest.ok ? 'Succeeded' : 'Failed'}, ${s.ci.latest.day}` : '-'}</text>`
  o += `<text class="small" x="602" y="${y + 230}">Total runs</text><text class="label" x="872" y="${y + 230}" text-anchor="end">${s.ci.ok + s.ci.failed + s.ci.skipped}</text>`

  // row 4: repositories and records
  y = 698
  o += panel(12, y, 560, 290, 'Repositories', 'Most recent commits first')
  const cols = [[30, 'Repository', 'start'], [180, 'Status', 'start'], [252, 'Language', 'start'], [378, 'Commits', 'end'], [442, 'Lines', 'end'], [474, 'PRs', 'end'], [554, 'Last commit', 'end']]
  cols.forEach(([x, t, a]) => (o += `<text class="small" x="${x}" y="${y + 78}" text-anchor="${a}">${t}</text>`))
  o += `<line class="sep" x1="30" y1="${y + 88}" x2="554" y2="${y + 88}"/>`
  s.rows.forEach((row, i) => {
    const ry = y + 114 + i * 30
    const name = row.name.length > 17 ? row.name.slice(0, 16) + '.' : row.name
    o += `<text class="label ${row.private ? '' : 'strong'}" x="30" y="${ry}">${esc(name)}</text>`
    o += `<rect class="${row.active ? 'pill' : 'pill idle'}" x="180" y="${ry - 14}" width="56" height="20" rx="5"/><text class="${row.active ? 'pilltext' : 'pilltext idle'}" x="208" y="${ry}" text-anchor="middle">${row.active ? 'Active' : 'Stable'}</text>`
    o += `<text class="label" x="252" y="${ry}">${esc(row.lang.length > 12 ? row.lang.slice(0, 11) + '.' : row.lang)}</text>`
    o += `<text class="label strong" x="378" y="${ry}" text-anchor="end">${row.commits}</text><text class="label plus" x="442" y="${ry}" text-anchor="end">+${compact(row.lines)}</text>`
    o += `<text class="label" x="474" y="${ry}" text-anchor="end">${row.prs || '-'}</text><text class="label" x="554" y="${ry}" text-anchor="end">${row.last}</text>`
    if (i < s.rows.length - 1) o += `<line class="grid" x1="30" y1="${ry + 12}" x2="554" y2="${ry + 12}"/>`
  })

  o += panel(584, y, 304, 290, 'Activity records', 'Streaks and peak activity')
  const rec = s.records
  const cells = [
    ['Current streak', plural(rec.current, 'day'), rec.current ? `since ${rec.currentFrom}` : 'starts today'],
    ['Longest streak', plural(rec.longest, 'day'), rec.longestRange],
    ['Busiest day', plural(rec.busyDay, 'commit'), rec.busyDayOn],
    ['Busiest month', plural(rec.busyMonth, 'commit'), rec.busyMonthOn],
    ['Top weekday', rec.weekday, `${rec.weekdayShare}% of commits`],
    ['Peak hour', rec.hour, 'local time, UTC+3'],
  ]
  cells.forEach(([label, value, note], i) => {
    const x = i % 2 ? 744 : 602
    const cy2 = y + 80 + Math.floor(i / 2) * 68
    o += `<text class="small" x="${x}" y="${cy2}">${label}</text><text class="mid" x="${x}" y="${cy2 + 22}">${esc(value)}</text><text class="axis" x="${x}" y="${cy2 + 38}">${esc(note)}</text>`
    if (i % 2 === 0) o += `<line class="sep" x1="732" y1="${cy2 - 12}" x2="732" y2="${cy2 + 42}"/>`
    if (i < 4 && i % 2 === 0) o += `<line class="sep" x1="602" y1="${cy2 + 52}" x2="870" y2="${cy2 + 52}"/>`
  })

  const updated = local(new Date(NOW).toISOString())
  o += `<text class="axis" x="14" y="1012">updated ${fmtDay(dayKey(updated))} ${updated.getUTCFullYear()}, ${String(updated.getUTCHours()).padStart(2, '0')}:${String(updated.getUTCMinutes()).padStart(2, '0')} UTC+3</text>`
  o += `<text class="axis" x="${W - 14}" y="1012" text-anchor="end">commits on default branches of my own repositories</text>`

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="1024" viewBox="0 0 ${W} 1024" role="img" data-scope="${s.privateCount ? 'full' : 'public'}" aria-label="GitHub statistics for ${esc(login)}">
<style>
text { font-family: ${MONO}; fill: #c9f5d4; }
.panel { fill: #0a110c; stroke: #1d3a25; }
.kicker { fill: #00ff41; font-size: 13px; opacity: .8; }
.title { fill: #00ff41; font-size: 26px; font-weight: 700; letter-spacing: 2px; }
.cursor { animation: blink 1.1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }
.ptitle { fill: #e8fff0; font-size: 15px; font-weight: 700; }
.psub, .small { fill: #7fa98a; font-size: 11.5px; }
.label { font-size: 12.5px; }
.strong { fill: #e8fff0; font-weight: 700; }
.plus { fill: #00ff41; }
.big { fill: #e8fff0; font-size: 27px; font-weight: 700; }
.mid { fill: #e8fff0; font-size: 18px; font-weight: 700; }
.axis { fill: #5d8268; font-size: 10.5px; }
.tipv { fill: #e8fff0; font-size: 13px; font-weight: 700; }
.sep { stroke: #1d3a25; }
.grid { stroke: #14271a; }
.line { stroke: #00ff41; stroke-width: 2.4; }
.prior { stroke: #5d8268; stroke-width: 1.4; stroke-dasharray: 5 4; }
.area { fill: rgba(0, 255, 65, 0.08); }
.dot { fill: #00ff41; }
.peak { fill: #0a110c; stroke: #00ff41; stroke-width: 2.4; }
.peakline { stroke: #00ff41; stroke-width: 1; stroke-dasharray: 2 3; opacity: .6; }
.tip { fill: #0f1c13; stroke: #1d3a25; }
.pill { fill: rgba(0, 255, 65, 0.1); stroke: rgba(0, 255, 65, 0.45); }
.pilltext { fill: #00ff41; font-size: 11px; font-weight: 700; }
.pill.down { fill: rgba(255, 92, 92, 0.1); stroke: rgba(255, 92, 92, 0.45); }
.pilltext.down { fill: #ff7a7a; }
.pill.idle { fill: rgba(127, 169, 138, 0.08); stroke: #2b4733; }
.pilltext.idle { fill: #7fa98a; }
.ringbg { stroke: #14271a; }
</style>
<rect width="${W}" height="1024" rx="14" fill="#050a06"/>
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
