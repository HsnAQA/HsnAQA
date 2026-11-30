// Builds stats.svg for the profile README from the GitHub GraphQL API:
//   headline numbers, current and longest streak, top languages of the
//   public repositories and a 52-week activity graph.
// Usage: GITHUB_TOKEN=... node scripts/build-stats.js <output dir> [login]
// Uses the same monospace stack as rain.svg and follows the viewer's
// light or dark theme, because GitHub serves README images as plain SVG.
const fs = require('fs')
const path = require('path')

const out = process.argv[2] || '.'
const login = process.argv[3] || 'HsnAQA'
const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error('GITHUB_TOKEN is required')
  process.exit(1)
}

const MONO = "'Cascadia Mono','Consolas','DejaVu Sans Mono','Menlo','Courier New',monospace"
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const query = `query($login: String!) {
  user(login: $login) {
    contributionsCollection {
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
    }
    repositories(ownerAffiliations: OWNER, privacy: PUBLIC, first: 100) {
      totalCount
      nodes { isFork languages(first: 10, orderBy: {field: SIZE, direction: DESC}) { edges { size node { name } } } }
    }
  }
}`

async function fetchUser() {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-stats' },
    body: JSON.stringify({ query, variables: { login } }),
  })
  const body = await res.json()
  if (!res.ok || body.errors) throw new Error(JSON.stringify(body.errors || body))
  return body.data.user
}

function streaks(days) {
  let longest = 0
  let run = 0
  for (const d of days) {
    run = d.contributionCount > 0 ? run + 1 : 0
    longest = Math.max(longest, run)
  }
  // Today may still be empty, so the current streak may end yesterday.
  let current = 0
  let i = days.length - 1
  if (i >= 0 && days[i].contributionCount === 0) i--
  for (; i >= 0 && days[i].contributionCount > 0; i--) current++
  return { current, longest }
}

function topLanguages(repos, count) {
  const totals = new Map()
  for (const repo of repos) {
    if (repo.isFork) continue
    for (const edge of repo.languages.edges) {
      totals.set(edge.node.name, (totals.get(edge.node.name) || 0) + edge.size)
    }
  }
  const sum = [...totals.values()].reduce((a, b) => a + b, 0) || 1
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([name, size]) => ({ name, share: size / sum }))
}

function render(user) {
  const calendar = user.contributionsCollection.contributionCalendar
  const days = calendar.weeks.flatMap(w => w.contributionDays)
  const { current, longest } = streaks(days)
  const langs = topLanguages(user.repositories.nodes, 5)
  const weeks = calendar.weeks.slice(-52).map(w => w.contributionDays.reduce((a, d) => a + d.contributionCount, 0))
  const peak = Math.max(1, ...weeks)

  const W = 900
  const H = 300
  const days_ = n => `${n} ${n === 1 ? 'day' : 'days'}`
  const cards = [
    ['Contributions, last year', calendar.totalContributions],
    ['Current streak', days_(current)],
    ['Longest streak', days_(longest)],
    ['Public repositories', user.repositories.totalCount],
  ]

  let s = ''
  const cardW = 210
  cards.forEach(([label, value], i) => {
    const x = 12 + i * (cardW + 10)
    s += `<rect class="card" x="${x}" y="12" width="${cardW}" height="78" rx="8"/>`
    s += `<text class="value" x="${x + 16}" y="52">${esc(value)}</text>`
    s += `<text class="label" x="${x + 16}" y="76">${esc(label)}</text>`
  })

  s += `<text class="head" x="12" y="124">&gt; top languages, public repositories</text>`
  langs.forEach((l, i) => {
    const y = 144 + i * 26
    const pct = (l.share * 100).toFixed(1)
    s += `<text class="label" x="12" y="${y + 12}">${esc(l.name)}</text>`
    s += `<rect class="track" x="170" y="${y + 2}" width="230" height="12" rx="3"/>`
    s += `<rect class="bar" x="170" y="${y + 2}" width="${Math.max(2, 230 * l.share).toFixed(1)}" height="12" rx="3"/>`
    s += `<text class="label" x="410" y="${y + 12}">${pct}%</text>`
  })

  s += `<text class="head" x="480" y="124">&gt; activity, last 52 weeks</text>`
  const gx = 480
  const gy = 272
  const gh = 124
  const bw = 7
  weeks.forEach((v, i) => {
    const h = v === 0 ? 2 : Math.max(3, (v / peak) * gh)
    s += `<rect class="${v === 0 ? 'track' : 'bar'}" x="${gx + i * 8}" y="${(gy - h).toFixed(1)}" width="${bw}" height="${h.toFixed(1)}" rx="1.5"/>`
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="GitHub statistics for ${esc(login)}">
<style>
text { font-family: ${MONO}; }
.card { fill: rgba(0, 255, 65, 0.06); stroke: rgba(0, 255, 65, 0.35); }
.value { fill: #00ff41; font-size: 26px; font-weight: 700; }
.label { fill: #9be7a8; font-size: 13px; }
.head { fill: #00ff41; font-size: 14px; font-weight: 700; }
.bar { fill: #00ff41; }
.track { fill: rgba(0, 255, 65, 0.15); }
@media (prefers-color-scheme: light) {
  .card { fill: rgba(26, 127, 55, 0.06); stroke: rgba(26, 127, 55, 0.4); }
  .value, .head, .bar { fill: #1a7f37; }
  .label { fill: #2f5d3a; }
  .track { fill: rgba(26, 127, 55, 0.15); }
}
</style>
${s}
</svg>
`
}

fetchUser()
  .then(user => {
    fs.mkdirSync(out, { recursive: true })
    fs.writeFileSync(path.join(out, 'stats.svg'), render(user))
    console.log('wrote', path.join(out, 'stats.svg'))
  })
  .catch(err => {
    console.error(err.message)
    process.exit(1)
  })
