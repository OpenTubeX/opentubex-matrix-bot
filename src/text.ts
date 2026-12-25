export const limits = { reportsPerUser: 10, reportsTotal: 20, repliesPerUser: 30, linksPerMessage: 3 }

export interface Command {
  kind: 'bug' | 'feature' | 'help'
  title: string
  description: string
}

export function parseCommand(text: string): Command | undefined {
  const match = /^!(bug|feature|help)(?![^\s])[ \t]*([^\n]*)\n?([\s\S]*)$/i.exec(text.trim())
  if (!match) return
  return { kind: match[1].toLowerCase() as Command['kind'], title: match[2].trim().slice(0, 256), description: match[3].trim() }
}

// Splits text so that odd indexes are code, which mentions and references skip. Like on GitHub,
// code blocks start on their own line, so stray backticks cannot hide a mention.
const code = /(^ {0,3}```[^`\n]*\n[\s\S]*?^ {0,3}```|`[^`\n]*`)/m

// Matrix IDs and pasted handles must not ping GitHub users.
function withoutMentions(text: string) {
  return text
    .split(code)
    .map((part, index) => (index % 2 ? part : part.replace(/(^|[^\w`/])@(?=[\w-])/g, '$1@\u2060')))
    .join('')
}

// Finds #123 references, ignoring URL fragments and word#123.
export function issueReferences(text: string) {
  const numbers = new Set<number>()
  for (const [index, part] of text.split(code).entries()) {
    if (index % 2) continue
    for (const match of part.matchAll(/(?<![\w&#/])#(\d{1,6})(?![\w-])/g)) {
      if (Number(match[1]) > 0) numbers.add(Number(match[1]))
    }
  }
  return [...numbers].slice(0, limits.linksPerMessage)
}

export interface IssueSummary {
  number: number
  title: string
  state: 'open' | 'closed'
  state_reason?: string | null
  html_url: string
  pull_request?: { merged_at?: string | null }
}

function status(issue: IssueSummary) {
  const kind = issue.pull_request ? 'pull request' : 'issue'
  if (issue.state === 'open') return `open ${kind}`
  if (issue.pull_request?.merged_at) return 'merged pull request'
  const reason = issue.state_reason === 'not_planned' ? ', not planned' : issue.state_reason === 'duplicate' ? ', duplicate' : ''
  return `closed ${kind}${reason}`
}

function fit(header: string, text: string) {
  const available = 65_536 - header.length - 100
  const body = text.length > available ? `${text.slice(0, available).replace(/[\uD800-\uDBFF]$/, '')}\n\n> Truncated to fit GitHub.` : text
  return `${header}\n\n${body}`
}

export function issueBody(sender: string, link: string, description: string) {
  return fit(`Reported by \`${sender}\` on [Matrix](${link}).`, description ? withoutMentions(description) : '_No description._')
}

export function commentBody(sender: string, link: string, text: string) {
  return fit(`\`${sender}\` on [Matrix](${link}):`, withoutMentions(text))
}

export const removedReport = {
  title: 'Removed report',
  body: 'The reporter or a moderator removed this report on Matrix.',
}

export function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)
}

export interface Notice {
  body: string
  html?: string
}

const newIssue = 'https://github.com/OpenTubeX/OpenTubeX/issues/new/choose'

export const notices = {
  help: {
    body: [
      'Report a bug or request a feature on GitHub without a GitHub account. Start a message with:',
      '',
      '!bug Short summary',
      'What happened and the steps to reproduce it.',
      '',
      '!feature Short summary',
      'What you want and why.',
      '',
      `I then ask the questions from our GitHub form in a thread and post your report publicly on GitHub with your Matrix ID. Later replies in the thread become comments on GitHub, and GitHub comments show up in the thread. You can file ${limits.reportsPerUser} reports a day.`,
      '',
      'Mention an issue like #123 and I reply with its title and status.',
    ].join('\n'),
    html: [
      '<p>Report a bug or request a feature on GitHub without a GitHub account. Start a message with:</p>',
      '<pre><code>!bug Short summary\nWhat happened and the steps to reproduce it.</code></pre>',
      '<pre><code>!feature Short summary\nWhat you want and why.</code></pre>',
      `<p>I then ask the questions from our GitHub form in a thread and post your report publicly on GitHub with your Matrix ID. Later replies in the thread become comments on GitHub, and GitHub comments show up in the thread. You can file ${limits.reportsPerUser} reports a day.</p>`,
      '<p>Mention an issue like #123 and I reply with its title and status.</p>',
    ].join(''),
  },
  filed: (number: number, url: string): Notice => ({
    body: `Filed as #${number}: ${url}\nReplies in this thread become comments on GitHub, and GitHub comments show up here.`,
    html: `<p>Filed as <a href="${escapeHtml(url)}">#${number}</a>. Replies in this thread become comments on GitHub, and GitHub comments show up here.</p>`,
  }),
  limit: {
    body: `Too many reports today. Try again tomorrow, or file it on GitHub: ${newIssue}`,
    html: `<p>Too many reports today. Try again tomorrow, or <a href="${newIssue}">file it on GitHub</a>.</p>`,
  },
  failed: {
    body: `I could not file this report. Try again later, or file it on GitHub: ${newIssue}`,
    html: `<p>I could not file this report. Try again later, or <a href="${newIssue}">file it on GitHub</a>.</p>`,
  },
  open: { body: 'This thread already has an unfinished report. Start another one with a new message in the room.' },
  invalid: (hint: string): Notice => ({ body: `I cannot use that answer. ${hint}` }),
  canceled: { body: 'Canceled. Nothing was posted on GitHub.' },
  expired: { body: 'I dropped this report because it was unfinished for a day. Send the command again to start over.' },
  issues: (issues: IssueSummary[]): Notice => ({
    body: issues.map(issue => `#${issue.number} ${issue.title} (${status(issue)}): ${issue.html_url}`).join('\n'),
    html: issues
      .map(issue => `<a href="${escapeHtml(issue.html_url)}">#${issue.number}</a> ${escapeHtml(issue.title)} <em>(${status(issue)})</em>`)
      .join('<br>'),
  }),
  slow: { body: 'You are sending replies too quickly. I stopped copying them to GitHub for the next hour.' },
  file: { body: 'Files are not copied to GitHub. Describe what it shows, or upload it somewhere public and post the link.' },
} satisfies Record<string, Notice | ((...args: never[]) => Notice)>
