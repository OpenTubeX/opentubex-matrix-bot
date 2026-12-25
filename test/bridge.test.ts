import { env, exports } from 'cloudflare:workers'
import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { limits } from '../src/text'
import type { MatrixEvent } from '../src/matrix'
import { edit, fakeServices, inThread, message, redaction, room } from './fake'

const alice = '@alice:example.org'
const bob = '@bob:example.org'
const stub = () => env.BRIDGE.getByName('bridge')
let services: ReturnType<typeof fakeServices>
let batches: number

async function tick() {
  await runInDurableObject(stub(), async instance => {
    instance.http = services.http
    await instance.tick()
  })
}

// Syncs the bot's earlier messages followed by the given events.
async function receive(...events: MatrixEvent[]) {
  services.batch(`s${batches}`, `s${++batches}`, [...services.echoes.splice(0), ...events])
  await tick()
}

const lastSent = () => String(services.sent().at(-1)?.body?.body)
const filedBody = () => String(services.github('POST', '/issues').at(-1)?.body?.body)

async function fileReport() {
  await receive(message('$report', alice, '!bug Player freezes\nIt stops after @someone joins. `@code` stays.'))
  await receive(message('$yes', alice, 'yes', inThread('$report')))
  await receive(message('$os', alice, 'linux and Android 16', inThread('$report')))
  await receive(message('$version', alice, 'v1.2.3', inThread('$report')))
  await receive(message('$done', alice, 'done', inThread('$report')))
}

async function webhook(event: string, payload: unknown, secret = 'webhook-secret') {
  const body = JSON.stringify(payload)
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))
  const hex = Array.from(signature, byte => byte.toString(16).padStart(2, '0')).join('')
  return exports.default.fetch(
    new Request('https://bot.test/github', {
      method: 'POST',
      body,
      headers: { 'x-github-event': event, 'x-github-delivery': crypto.randomUUID(), 'x-hub-signature-256': `sha256=${hex}` },
    }),
  )
}

const comment = (id: number, login: string, body: string) => ({
  action: 'created',
  repository: { full_name: 'OpenTubeX/OpenTubeX' },
  sender: { login },
  issue: { number: 101, html_url: 'https://github.com/OpenTubeX/OpenTubeX/issues/101' },
  comment: { id, body, user: { login }, html_url: `https://github.com/OpenTubeX/OpenTubeX/issues/101#issuecomment-${id}` },
})

beforeEach(async () => {
  services = fakeServices()
  batches = 0
  // Joins the room and skips its history.
  await tick()
})

afterEach(() => reset())

it('asks for the fields of the issue form', async () => {
  await receive(
    message('$report', alice, '!bug Player freezes\nIt stops after @someone joins. `@code` stays.'),
    message('$help', bob, '!bug'),
    message('$chat', bob, 'Hello'),
  )
  const [first, help] = services.sent()
  expect(first.body).toMatchObject({ 'm.mentions': { user_ids: [alice] }, 'm.relates_to': inThread('$report') })
  expect(first.body?.body).toContain('**Guidelines** (1/3)')
  expect(help.body).toMatchObject({ 'm.relates_to': inThread('$help') })
  expect(services.sent()).toHaveLength(2)

  // The command already described the bug, so that question is not asked.
  await receive(message('$other', bob, 'yes', inThread('$report')), message('$yes', alice, 'Yes', inThread('$report')))
  expect(lastSent()).toContain('**Operating System** (3/3)')
  expect(lastSent()).toContain('2. Linux')
  await receive(message('$wrong', alice, '9', inThread('$report')))
  expect(lastSent()).toMatch(/^I cannot use that answer/)
  // Clients without threads send a plain reply to the question.
  await receive(message('$os', alice, '3, linux', { 'm.in_reply_to': { event_id: '$bot3' } }))
  expect(lastSent()).toContain('**Last working version** (optional, 1/2)')
  await receive(message('$skip', alice, 'skip', inThread('$report')))
  expect(services.github('POST', '/issues')).toEqual([])
  await receive(message('$log', alice, 'line 1\nline 2', inThread('$report')))

  expect(services.github('POST', '/issues')).toEqual([
    expect.objectContaining({
      body: {
        title: 'Player freezes',
        type: 'Bug',
        body: [
          `Reported by \`${alice}\` on [Matrix](https://matrix.to/#/${encodeURIComponent(room)}/%24report).`,
          '### Guidelines',
          '- [x] I searched the tracker',
          '### Describe the bug',
          'It stops after @⁠someone joins. `@code` stays.',
          '### Last working version',
          '_No response_',
          '### Operating System',
          'Linux, Android',
          '### Diagnostic report',
          '```text\nline 1\nline 2\n```',
        ].join('\n\n'),
      },
    }),
  ])
  expect(lastSent()).toContain('#101')
})

it('adds messages sent before a question arrived to the previous answer', async () => {
  await receive(message('$report', alice, '!bug Player freezes'), message('$early', alice, 'It stops', inThread('$report')))
  await receive(message('$yes', alice, 'yes', inThread('$report')))
  await receive(message('$os', alice, 'Linux', inThread('$report')))
  const image = message('$image', alice, 'shot.png', inThread('$report'), { msgtype: 'm.image' })
  await receive(message('$version', alice, 'v1.2.3', inThread('$report')), message('$more', alice, 'v1.2.2 too', inThread('$report')), image)
  await receive(message('$done', alice, 'done', inThread('$report')))

  expect(filedBody()).toContain('### Describe the bug\n\nIt stops\n\n###')
  expect(filedBody()).toContain('### Last working version\n\nv1.2.3\n\nv1.2.2 too\n\n[Image on Matrix](https://matrix.to/')
  expect(services.github('POST', '/issues/101/comments')).toEqual([])
})

it('mirrors edits and removals of answers', async () => {
  await fileReport()
  await receive(
    edit('$edit1', alice, '$report', '!bug Player stalls\nIt stalls'),
    edit('$edit2', alice, '$os', 'Windows'),
    edit('$edit3', bob, '$os', 'Other'),
    redaction('$removed', '@mod:example.org', '$version'),
  )
  const updated = services.github('PATCH', '/issues/101')
  expect(updated).toHaveLength(3)
  expect(updated[2].body?.title).toBe('Player stalls')
  expect(updated[2].body?.body).toContain('It stalls')
  expect(updated[2].body?.body).toContain('### Operating System\n\nWindows\n')
  expect(updated[2].body?.body).toContain('### Last working version\n\n_No response_')

  // Nothing may bring the text back after the report itself is removed.
  await receive(redaction('$gone', alice, '$report'), edit('$edit4', alice, '$os', 'Linux'))
  expect(services.github('PATCH', '/issues/101').at(-1)?.body).toMatchObject({ title: 'Removed report', state: 'closed' })
})

it('ends unfinished reports', async () => {
  await receive(message('$canceled', alice, '!bug First\nText'))
  await receive(message('$cancel', alice, 'cancel', inThread('$canceled')))
  expect(lastSent()).toMatch(/^Canceled/)

  const age = () => runInDurableObject(stub(), (_, state) => void state.storage.sql.exec('UPDATE reports SET updated = 0'))
  await receive(message('$dropped', alice, '!bug Second\nText'))
  await age()
  await receive()
  expect(lastSent()).toMatch(/^I dropped this report/)
  expect(services.github('POST', '/issues')).toEqual([])

  await receive(message('$required', alice, '!bug Third\nText'))
  await receive(message('$yes', alice, 'yes', inThread('$required')))
  await receive(message('$os', alice, 'Linux', inThread('$required')))
  await age()
  await receive()
  expect(services.github('POST', '/issues').map(call => call.body?.title)).toEqual(['Third'])
  expect(lastSent()).toContain('#101')
})

it('mirrors the thread of a filed report both ways', async () => {
  await fileReport()
  expect(filedBody()).toContain('### Operating System\n\nLinux, Android')
  const filed = services.sent().length

  await receive(
    message('$reply', bob, 'Same here', inThread('$report')),
    edit('$fix', bob, '$reply', 'Same here on Android'),
    edit('$forged', bob, '$report', '!bug Something else'),
    redaction('$removed', '@mod:example.org', '$reply'),
  )

  const posted = services.github('POST', '/issues/101/comments')
  expect(posted).toHaveLength(1)
  expect(posted[0].body?.body).toMatch(new RegExp(`^\`${bob}\` on \\[Matrix\\]\\(.+%24reply\\):\n\nSame here$`))
  expect(services.github('PATCH', '/issues/comments/1001')[0].body?.body).toContain('Same here on Android')
  expect(services.github('PATCH', '/issues/101')).toEqual([])
  expect(services.github('DELETE', '/issues/comments/1001')).toHaveLength(1)

  expect(services.sent()).toHaveLength(filed)
  expect((await webhook('issue_comment', comment(5, 'maintainer', 'Which version?'), 'wrong')).status).toBe(401)
  expect((await webhook('issue_comment', comment(6, 'opentubex-matrix[bot]', 'Mirrored'))).status).toBe(204)
  expect((await webhook('issue_comment', comment(7, 'maintainer', 'Which version?'))).status).toBe(204)
  await runInDurableObject(stub(), instance => {
    instance.http = services.http
  })
  await runDurableObjectAlarm(stub())

  const relayed = services.sent().slice(filed)
  expect(relayed).toHaveLength(1)
  expect(relayed[0].body).toMatchObject({
    msgtype: 'm.text',
    body: 'maintainer on GitHub: Which version?',
    'm.mentions': { user_ids: [alice] },
    'm.relates_to': inThread('$report'),
  })
  expect(relayed[0].body?.formatted_body).toContain('<p>Which version?</p>')
})

it('retries a failed batch without asking or filing twice', async () => {
  // Fails the first request to each of these paths once it went through.
  const failing = new Set(['/markdown', '/repos/OpenTubeX/OpenTubeX/issues/101/comments'])
  const http = services.http
  services.http = async (input, init) => {
    const response = await http(input, init)
    return failing.delete(new URL(input).pathname) ? Response.json({}, { status: 502 }) : response
  }
  services.batch('s0', 's1', [message('$report', alice, '!bug First\nText'), message('$second', bob, '!feature Second')])
  await expect(tick()).rejects.toThrow('failed with 502')
  await tick()
  batches = 1
  await receive(message('$yes', alice, 'yes', inThread('$report')))
  await receive(message('$os', alice, 'Linux', inThread('$report')))

  // The batch that files the report fails on a later message.
  const events = [message('$done', alice, 'done', inThread('$report')), message('$reply', bob, 'Same here', inThread('$report'))]
  await expect(receive(...events)).rejects.toThrow('failed with 502')
  await tick()

  expect(services.github('POST', '/issues').filter(call => call.path.endsWith('/issues')).map(call => call.body?.title)).toEqual(['First'])
  const transactions = services.sent().map(call => decodeURIComponent(call.path.split('/').at(-1) ?? ''))
  expect(transactions).toEqual(['ask:$report', 'ask:$second', 'ask:$yes', 'ask:$os', 'filed:$report'])
})

it('links issues mentioned in chat once per half hour', async () => {
  services.batch('s0', 's1', [
    message('$ask', bob, 'Is this #12 or `#13`? Not #999, page#14, or https://example.org/#15. Again #12.'),
    message('$again', alice, 'Back to #12'),
  ])
  await tick()

  expect(services.github('GET', '/issues/').map(call => call.path.split('/').at(-1))).toEqual(['12', '999'])
  expect(services.sent()).toHaveLength(1)
  expect(services.sent()[0].body).toMatchObject({
    msgtype: 'm.notice',
    body: '#12 Issue 12 (open issue): https://github.com/OpenTubeX/OpenTubeX/issues/12',
    'm.relates_to': { 'm.in_reply_to': { event_id: '$ask' } },
  })
})

it('limits reports per Matrix user', async () => {
  services.batch(
    's0',
    's1',
    Array.from({ length: limits.reportsPerUser + 1 }, (_, index) => message(`$${index}`, alice, `!bug Report ${index}`)),
  )
  await tick()

  expect(services.sent()).toHaveLength(limits.reportsPerUser + 1)
  expect(lastSent()).toMatch(/^Too many reports today/)
})
