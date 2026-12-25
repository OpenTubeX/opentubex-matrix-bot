import { DurableObject } from 'cloudflare:workers'
import { type Answer, descriptionField, done, type Form, hint, InvalidForm, nextField, parseForm, question, readAnswer, report } from './form'
import { GitHub } from './github'
import { describe, type Fetch, HttpError } from './http'
import { fileLink, isFile, Matrix, type MatrixEvent, messageText, permalink, threadRelation } from './matrix'
import { type Command, commentBody, escapeHtml, issueBody, issueReferences, type IssueSummary, limits, type Notice, notices, parseCommand, removedReport } from './text'
import type { GitHubEvent } from './webhook'

const pollInterval = 15_000
// Keeps the questions coming while someone is answering them.
const busyPollInterval = 3_000
const minute = 60_000
const hour = 3_600_000
const day = 24 * hour
// Keeps a conversation about one issue from repeating its link.
const linkCooldown = 30 * minute
// Leaves room for the HTML copy within Matrix's 64 KiB event limit.
const maxRelayedText = 20_000
const unasked = -1
const templates = {
  bug: '.github/ISSUE_TEMPLATE/bug_report.yaml',
  feature: '.github/ISSUE_TEMPLATE/feature_request.yaml',
}

interface Thread {
  root: string
  source: string
  room: string
  issue: number
  reporter: string
}

// A report from its command on. It is open until the bot has confirmed the filed issue.
interface Report {
  source: string
  root: string
  room: string
  reporter: string
  title: string
  // The issue form as JSON, so template changes do not affect reports that are already started.
  form: string
  // The question in the thread: the index of its field, its event, and whether the event has
  // come back from the homeserver. The event is null while the bot owes the next message, and
  // empty once the issue is filed.
  asked: number
  prompt: string | null
  seen: number
  updated: number
}

interface Message {
  event: string
  room: string
  issue: number
  comment: number
  sender: string
  origin: 'matrix' | 'github'
}

const schema = [
  'CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  // root is the Matrix thread, source the command event that filed the issue.
  'CREATE TABLE IF NOT EXISTS threads (root TEXT PRIMARY KEY, source TEXT NOT NULL UNIQUE, room TEXT NOT NULL, issue INTEGER NOT NULL UNIQUE, reporter TEXT NOT NULL)',
  // Pairs each Matrix event with the GitHub comment it mirrors, in either direction.
  'CREATE TABLE IF NOT EXISTS messages (event TEXT PRIMARY KEY, room TEXT NOT NULL, issue INTEGER NOT NULL, comment INTEGER NOT NULL UNIQUE, sender TEXT NOT NULL, origin TEXT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS reports (source TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, room TEXT NOT NULL, reporter TEXT NOT NULL, title TEXT NOT NULL, form TEXT NOT NULL, asked INTEGER NOT NULL, prompt TEXT, seen INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL)",
  'CREATE TABLE IF NOT EXISTS answers (event TEXT PRIMARY KEY, source TEXT NOT NULL, field INTEGER NOT NULL, value TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS answers_source ON answers (source)',
  'CREATE TABLE IF NOT EXISTS usage (user TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS usage_user ON usage (user, kind, at)',
  'CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL)',
]

// Skips events that can never succeed and keeps the rest for the next tick.
function permanent(error: unknown) {
  return error instanceof InvalidForm || (error instanceof HttpError && !error.retry)
}

export class Bridge extends DurableObject<Env> {
  // Replaced in tests.
  http: Fetch = (input, init) => fetch(input, init)
  private sql = this.ctx.storage.sql
  private rooms = this.env.MATRIX_ROOMS.split(',').map(room => room.trim()).filter(Boolean)
  private matrix = new Matrix(this.env.MATRIX_HOMESERVER, this.env.MATRIX_ACCESS_TOKEN, (input, init) => this.http(input, init))
  private github = new GitHub(this.env.GITHUB_APP_ID, this.env.GITHUB_APP_PRIVATE_KEY, this.env.ISSUE_REPOSITORY, (input, init) => this.http(input, init))

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    for (const statement of schema) this.sql.exec(statement)
  }

  async start() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now())
  }

  async receive(event: GitHubEvent) {
    this.sql.exec('INSERT INTO outbox (payload) VALUES (?)', JSON.stringify(event))
    await this.ctx.storage.setAlarm(Date.now())
  }

  async alarm() {
    try {
      await this.tick()
    } catch (error) {
      console.error(`Bridge tick failed: ${describe(error)}`)
    } finally {
      const busy = this.find("SELECT 1 FROM reports WHERE prompt IS NOT '' AND updated > ?", Date.now() - 10 * minute)
      await this.ctx.storage.setAlarm(Date.now() + (busy ? busyPollInterval : pollInterval))
    }
  }

  async tick() {
    if (!this.rooms.length) throw new Error('MATRIX_ROOMS is empty')
    await this.drain()
    await this.poll()
    await this.expire()
  }

  private state(key: string) {
    return this.sql.exec<{ value: string }>('SELECT value FROM state WHERE key = ?', key).toArray()[0]?.value
  }

  private setState(key: string, value: string) {
    this.sql.exec('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)
  }

  private find<T>(query: string, ...bindings: (string | number)[]) {
    return this.sql.exec(query, ...bindings).toArray()[0] as T | undefined
  }

  private used(kind: string, since: number, user?: string) {
    const query = `SELECT COUNT(*) AS count FROM usage WHERE kind = ? AND at > ?${user ? ' AND user = ?' : ''}`
    return this.sql.exec<{ count: number }>(query, kind, Date.now() - since, ...(user ? [user] : [])).one().count
  }

  private use(kind: string, user: string) {
    this.sql.exec('INSERT INTO usage (user, kind, at) VALUES (?, ?, ?)', user, kind, Date.now())
  }

  private async poll() {
    // Joining is idempotent, so a changed room list only has to be joined again.
    if (this.state('rooms') !== this.rooms.join(',')) {
      for (const room of this.rooms) await this.matrix.join(room)
      this.setState('rooms', this.rooms.join(','))
    }
    const since = this.state('since')
    if (!since) {
      // Starts from now instead of filing old room history.
      this.setState('user', await this.matrix.whoami())
      this.setState('since', (await this.matrix.sync(this.rooms)).next_batch)
      return
    }
    const sync = await this.matrix.sync(this.rooms, since)
    for (const [room, { timeline }] of Object.entries(sync.rooms?.join ?? {})) {
      if (!this.rooms.includes(room)) continue
      // The homeserver left out older events, which may include the bot's questions.
      if (timeline?.limited) this.sql.exec('UPDATE reports SET seen = 1 WHERE room = ?', room)
      for (const event of timeline?.events ?? []) {
        try {
          await this.handle(room, event)
        } catch (error) {
          // Until the batch is acknowledged, the next tick receives it again. Every step is
          // idempotent, so events handled before the failure are not mirrored twice.
          if (!permanent(error)) throw error
          console.error(`Skipped Matrix event: ${describe(error)}`)
        }
      }
    }
    this.setState('since', sync.next_batch)
    this.sql.exec('DELETE FROM usage WHERE at < ?', Date.now() - day)
    this.sql.exec("DELETE FROM state WHERE key LIKE 'linked:%' AND CAST(value AS INTEGER) < ?", Date.now() - linkCooldown)
  }

  private async handle(room: string, event: MatrixEvent) {
    if (event.sender === this.state('user')) {
      this.sql.exec('UPDATE reports SET seen = 1 WHERE prompt = ?', event.event_id)
      return
    }
    if (event.type === 'm.room.redaction') return this.redacted(event.redacts ?? event.content.redacts)
    if (event.type !== 'm.room.message') return
    const relation = event.content['m.relates_to']
    if (relation?.rel_type === 'm.replace') return this.edited(event, relation.event_id)
    // Notices come from bots, which must not talk to each other.
    if (event.content.msgtype === 'm.notice') return
    const root = (relation?.rel_type === 'm.thread' && relation.event_id) || event.event_id
    const thread = this.find<Thread>('SELECT * FROM threads WHERE root = ?', root)
    // A retried event is recorded already and only needs what the bot still owes.
    const recorded = 'SELECT source FROM reports WHERE source = ? UNION SELECT source FROM answers WHERE event = ?'
    const retried = this.find<{ source: string }>(recorded, event.event_id, event.event_id)
    if (retried) return this.proceed(retried.source, event.event_id)
    // Clients without threads answer with a plain reply to the question.
    const open = this.find<Report>('SELECT * FROM reports WHERE root = ? OR prompt = ?', root, relation?.['m.in_reply_to']?.event_id || root)
    const text = messageText(event.content)
    const command = text === undefined ? undefined : parseCommand(text)
    if (open && !thread && !command && event.sender === open.reporter) return this.answer(event, open, text)
    if (text !== undefined && !command) await this.linkIssues(room, event, relation?.rel_type === 'm.thread' ? root : undefined, text)
    if (thread) return this.reply(room, event, thread)
    if (!command) return
    if (command.kind === 'help' || !command.title) return this.notice(room, root, `help:${event.event_id}`, notices.help)
    if (open) return this.notice(room, root, `open:${event.event_id}`, notices.open)
    if (this.reports(event.sender) >= limits.reportsPerUser || this.reports() >= limits.reportsTotal) {
      return this.notice(room, root, `limit:${event.event_id}`, notices.limit)
    }
    await this.begin(room, root, event, command.kind, command)
  }

  // Counts open reports too, so nobody answers every question just to hit the limit.
  private reports(user?: string) {
    const query = `SELECT COUNT(*) AS count FROM reports WHERE prompt IS NOT ''${user ? ' AND reporter = ?' : ''}`
    return this.used('report', day, user) + this.sql.exec<{ count: number }>(query, ...(user ? [user] : [])).one().count
  }

  private async begin(room: string, root: string, event: MatrixEvent, kind: keyof typeof templates, { title, description }: Command) {
    let form
    try {
      form = parseForm(await this.github.file(templates[kind]))
    } catch (error) {
      if (permanent(error)) await this.notice(room, root, `failed:${event.event_id}`, notices.failed)
      throw error
    }
    this.sql.exec(
      'INSERT INTO reports (source, root, room, reporter, title, form, asked, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      event.event_id,
      root,
      room,
      event.sender,
      title,
      JSON.stringify(form),
      unasked,
      Date.now(),
    )
    if (description) this.record(event.event_id, event.event_id, descriptionField(form.fields), description)
    await this.proceed(event.event_id, event.event_id)
  }

  private answers(source: string) {
    return this.sql.exec('SELECT event, field, value FROM answers WHERE source = ? ORDER BY rowid', source).toArray() as unknown as Answer[]
  }

  private record(event: string, source: string, field: number, value: string) {
    this.sql.exec(
      'INSERT INTO answers (event, source, field, value) VALUES (?, ?, ?, ?) ON CONFLICT (event) DO UPDATE SET value = excluded.value',
      event,
      source,
      field,
      value,
    )
  }

  private forget(source: string) {
    this.sql.exec('DELETE FROM answers WHERE source = ?', source)
    this.sql.exec('DELETE FROM reports WHERE source = ?', source)
  }

  private async answer(event: MatrixEvent, open: Report, text: string | undefined) {
    const { source, room, root } = open
    const word = /^!?(skip|done|cancel)$/i.exec(text ?? '')?.[1].toLowerCase()
    if (word === 'cancel') {
      await this.notice(room, root, `canceled:${event.event_id}`, notices.canceled)
      return this.forget(source)
    }
    const { fields } = JSON.parse(open.form) as Form
    const answers = this.answers(source)
    // A message sent before the question reached the room continues the previous answer.
    const index = open.seen ? open.asked : (answers.at(-1)?.field ?? descriptionField(fields))
    const field = fields[index]
    if (!field || !(text || isFile(event.content)) || (!open.seen && (word || field.type !== 'text'))) return
    let value: string | undefined
    if (word === 'done') value = field.required ? undefined : ''
    else if (text !== undefined) value = readAnswer(field, text)
    else if (field.type === 'text') value = fileLink(room, event)
    if (value === undefined) return this.notice(room, root, `invalid:${event.event_id}`, notices.invalid(hint(field)))
    this.record(event.event_id, source, word === 'done' ? done : index, value)
    if (open.seen) this.sql.exec('UPDATE reports SET prompt = NULL, updated = ? WHERE source = ?', Date.now(), source)
    await this.proceed(source, event.event_id)
  }

  // Sends what the bot owes the reporter: the next question, or the filed issue.
  private async proceed(source: string, event: string) {
    const open = this.find<Report>('SELECT * FROM reports WHERE source = ? AND prompt IS NULL', source)
    if (!open) return
    const { room, root, reporter } = open
    const { fields } = JSON.parse(open.form) as Form
    let issue = this.find<Thread>('SELECT * FROM threads WHERE source = ?', source)?.issue
    const next = issue ? undefined : nextField(fields, this.answers(source))
    if (next !== undefined) {
      const text = question(fields, next, open.asked === unasked)
      const prompt = await this.matrix.send(room, `ask:${event}`, {
        msgtype: 'm.text',
        body: text,
        format: 'org.matrix.custom.html',
        formatted_body: await this.github.render(text),
        'm.mentions': { user_ids: [reporter] },
        'm.relates_to': threadRelation(root),
      })
      this.sql.exec('UPDATE reports SET asked = ?, prompt = ?, seen = 0 WHERE source = ?', next, prompt, source)
      return
    }
    issue ??= await this.file(open, event)
    await this.notice(room, root, `filed:${source}`, notices.filed(issue, this.issueUrl(issue)))
    this.sql.exec("UPDATE reports SET prompt = '' WHERE source = ?", source)
  }

  private issue({ source, room, reporter, title, form }: Report) {
    const { fields } = JSON.parse(form) as Form
    return { title, body: issueBody(reporter, permalink(room, source), report(fields, this.answers(source))) }
  }

  private async file(open: Report, event: string) {
    const { source, room, root, reporter } = open
    let issue
    try {
      issue = await this.github.createIssue({ ...this.issue(open), type: (JSON.parse(open.form) as Form).type })
    } catch (error) {
      if (permanent(error)) {
        await this.notice(room, root, `failed:${event}`, notices.failed)
        this.forget(source)
      }
      throw error
    }
    this.sql.exec('INSERT INTO threads (root, source, room, issue, reporter) VALUES (?, ?, ?, ?, ?)', root, source, room, issue.number, reporter)
    this.use('report', reporter)
    return issue.number
  }

  // Ends reports whose reporter stopped answering.
  private async expire() {
    const query = "SELECT * FROM reports WHERE prompt IS NOT '' AND updated < ?"
    for (const open of this.sql.exec(query, Date.now() - day).toArray() as unknown as Report[]) {
      const { source, room, root } = open
      const { fields } = JSON.parse(open.form) as Form
      const next = nextField(fields, this.answers(source))
      try {
        if (next !== undefined && fields[next].required) {
          await this.notice(room, root, `expired:${source}`, notices.expired)
          this.forget(source)
        } else {
          this.record(`expired:${source}`, source, done, '')
          this.sql.exec('UPDATE reports SET prompt = NULL WHERE source = ?', source)
          await this.proceed(source, `expired:${source}`)
        }
      } catch (error) {
        if (!permanent(error)) throw error
        console.error(`Dropped an unfinished report: ${describe(error)}`)
        this.forget(source)
      }
    }
  }

  private async linkIssues(room: string, event: MatrixEvent, threadRoot: string | undefined, text: string) {
    const issues: IssueSummary[] = []
    for (const number of issueReferences(text)) {
      if (Number(this.state(`linked:${room}:${number}`) ?? 0) > Date.now() - linkCooldown) continue
      const issue = await this.github.getIssue(number)
      if (issue) issues.push(issue)
    }
    if (!issues.length) return
    const notice = notices.issues(issues)
    const reply = { 'm.in_reply_to': { event_id: event.event_id } }
    await this.matrix.send(room, `links:${event.event_id}`, {
      msgtype: 'm.notice',
      body: notice.body,
      format: 'org.matrix.custom.html',
      formatted_body: notice.html,
      'm.mentions': {},
      'm.relates_to': threadRoot ? { rel_type: 'm.thread', event_id: threadRoot, is_falling_back: false, ...reply } : reply,
    })
    for (const issue of issues) this.setState(`linked:${room}:${issue.number}`, String(Date.now()))
  }

  private issueUrl(issue: number) {
    return `https://github.com/${this.env.ISSUE_REPOSITORY}/issues/${issue}`
  }

  private async reply(room: string, event: MatrixEvent, thread: Thread) {
    if (this.find('SELECT 1 FROM messages WHERE event = ?', event.event_id)) return
    const text = messageText(event.content)
    if (text === undefined) {
      return isFile(event.content) ? this.notice(room, thread.root, `file:${event.event_id}`, notices.file) : undefined
    }
    const used = this.used('reply', hour, event.sender)
    if (used >= limits.repliesPerUser) {
      this.use('reply', event.sender)
      // Says so once instead of answering every message of a flood.
      return used === limits.repliesPerUser ? this.notice(room, thread.root, `slow:${event.event_id}`, notices.slow) : undefined
    }
    const comment = await this.github.comment(thread.issue, commentBody(event.sender, permalink(room, event.event_id), text))
    this.sql.exec(
      "INSERT INTO messages (event, room, issue, comment, sender, origin) VALUES (?, ?, ?, ?, ?, 'matrix')",
      event.event_id,
      room,
      thread.issue,
      comment,
      event.sender,
    )
    this.use('reply', event.sender)
  }

  // Matrix accepts edits from anyone, so only the original sender's are mirrored.
  private async edited({ event_id, sender, content }: MatrixEvent, target: string | undefined) {
    const text = messageText(content['m.new_content'])
    if (!target || text === undefined) return
    const own = this.find<Report>('SELECT * FROM reports WHERE source = ? AND reporter = ?', target, sender)
    if (own) {
      const command = parseCommand(text)
      if (!command?.title || command.kind === 'help') return
      this.sql.exec('UPDATE reports SET title = ? WHERE source = ?', command.title, target)
      const { fields } = JSON.parse(own.form) as Form
      if (command.description) this.record(target, target, descriptionField(fields), command.description)
      else this.sql.exec('DELETE FROM answers WHERE event = ?', target)
      return this.refresh(target)
    }
    const answered = this.find<Report & Answer>('SELECT * FROM answers JOIN reports USING (source) WHERE event = ? AND reporter = ?', target, sender)
    if (answered) {
      const field = (JSON.parse(answered.form) as Form).fields[answered.field]
      if (!field) return
      const value = readAnswer(field, text)
      if (value === undefined) return this.notice(answered.room, answered.root, `invalid:${event_id}`, notices.invalid(hint(field)))
      this.record(target, answered.source, answered.field, value)
      return this.refresh(answered.source)
    }
    const thread = this.find<Thread>('SELECT * FROM threads WHERE source = ? AND reporter = ?', target, sender)
    if (thread) {
      const command = parseCommand(text)
      if (!command?.title || command.kind === 'help') return
      const body = issueBody(sender, permalink(thread.room, target), command.description)
      return this.github.updateIssue(thread.issue, { title: command.title, body })
    }
    const message = this.find<Message>("SELECT * FROM messages WHERE event = ? AND sender = ? AND origin = 'matrix'", target, sender)
    if (message) await this.github.editComment(message.comment, commentBody(sender, permalink(message.room, target), text))
  }

  // Updates the issue after an answer changed. Open reports have none yet.
  private async refresh(source: string) {
    const thread = this.find<Thread>('SELECT * FROM threads WHERE source = ?', source)
    const changed = this.find<Report>('SELECT * FROM reports WHERE source = ?', source)
    if (thread && changed) await this.github.updateIssue(thread.issue, this.issue(changed))
  }

  // Senders and moderators can redact, and both should take the text off GitHub.
  private async redacted(target: string | undefined) {
    if (!target) return
    const thread = this.find<Thread>('SELECT * FROM threads WHERE source = ?', target)
    if (thread) await this.github.updateIssue(thread.issue, { ...removedReport, state: 'closed', state_reason: 'not_planned' })
    this.forget(target)
    const source = this.find<{ source: string }>('SELECT source FROM answers WHERE event = ?', target)?.source
    if (source) {
      this.sql.exec('DELETE FROM answers WHERE event = ?', target)
      return this.refresh(source)
    }
    const message = this.find<Message>("SELECT * FROM messages WHERE event = ? AND origin = 'matrix'", target)
    if (!message) return
    try {
      await this.github.deleteComment(message.comment)
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error
    }
    this.sql.exec('DELETE FROM messages WHERE event = ?', target)
  }

  private async notice(room: string, root: string, transaction: string, notice: Notice) {
    await this.matrix.send(room, transaction, {
      msgtype: 'm.notice',
      body: notice.body,
      ...(notice.html && { format: 'org.matrix.custom.html', formatted_body: notice.html }),
      'm.mentions': {},
      'm.relates_to': threadRelation(root),
    })
  }

  private async drain() {
    const rows = this.sql.exec<{ id: number; payload: string }>('SELECT id, payload FROM outbox ORDER BY id').toArray()
    for (const { id, payload } of rows) {
      try {
        await this.deliver(JSON.parse(payload) as GitHubEvent)
      } catch (error) {
        if (!permanent(error)) throw error
        console.error(`Skipped GitHub event: ${describe(error)}`)
      }
      this.sql.exec('DELETE FROM outbox WHERE id = ?', id)
    }
  }

  private async relayed(event: Extract<GitHubEvent, { body: string }>) {
    const header = `${event.author} on GitHub`
    if (event.body.length > maxRelayedText) {
      const body = `${header}: ${event.body.slice(0, maxRelayedText)}…\n\nRead the rest on GitHub: ${event.url}`
      return { msgtype: 'm.text', body }
    }
    const html = await this.github.render(event.body)
    return {
      msgtype: 'm.text',
      body: `${header}: ${event.body}`,
      format: 'org.matrix.custom.html',
      // Links in the header would make clients preview the issue under every comment.
      formatted_body: `<p><strong>${escapeHtml(event.author)}</strong> on GitHub:</p>${html}`,
    }
  }

  private async deliver(event: GitHubEvent) {
    const thread = this.find<Thread>('SELECT * FROM threads WHERE issue = ?', event.issue)
    if (!thread) return
    const mentions = { user_ids: [thread.reporter] }
    if (event.kind === 'state') {
      const reason = event.reason === 'not_planned' ? ' as not planned' : event.reason === 'duplicate' ? ' as a duplicate' : ''
      const action = event.state === 'closed' ? `closed this issue${reason}` : 'reopened this issue'
      return this.matrix.send(thread.room, `gh-state:${event.delivery}`, {
        msgtype: 'm.notice',
        body: `${event.author} ${action} on GitHub.`,
        'm.mentions': mentions,
        'm.relates_to': threadRelation(thread.root),
      })
    }
    const message = this.find<Message>("SELECT * FROM messages WHERE comment = ? AND origin = 'github'", event.id)
    if (event.kind === 'comment') {
      if (message) return
      const content = await this.relayed(event)
      const sent = await this.matrix.send(thread.room, `gh-comment:${event.id}`, {
        ...content,
        'm.mentions': mentions,
        'm.relates_to': threadRelation(thread.root),
      })
      this.sql.exec(
        "INSERT INTO messages (event, room, issue, comment, sender, origin) VALUES (?, ?, ?, ?, ?, 'github')",
        sent,
        thread.room,
        thread.issue,
        event.id,
        event.author,
      )
      return
    }
    if (!message) return
    if (event.kind === 'edit') {
      const content = await this.relayed(event)
      return this.matrix.send(thread.room, `gh-edit:${event.delivery}`, {
        ...content,
        body: `* ${content.body}`,
        'm.new_content': { ...content, 'm.mentions': {} },
        'm.mentions': {},
        'm.relates_to': { rel_type: 'm.replace', event_id: message.event },
      })
    }
    await this.matrix.redact(thread.room, message.event, `gh-delete:${event.delivery}`)
    this.sql.exec('DELETE FROM messages WHERE event = ?', message.event)
  }
}
