import { expect, it } from 'vitest'
import { type Field, readAnswer } from '../src/form'
import { issueBody } from '../src/text'

it('finds options by number or name', () => {
  const field = (multiple: boolean, ...labels: string[]): Field => ({
    type: 'dropdown',
    label: 'Choice',
    description: '',
    placeholder: '',
    required: true,
    multiple,
    options: labels.map(label => ({ label, required: false })),
  })
  const install = field(false, '.apk (Android)', '.rpm', 'RPM repository', 'Lite (.apk / F-Droid)', "I don't know")
  expect(['apk', 'RPM', 'f-droid', 'i don’t know', '3', 'repo', '6', '0', '1, 2', 'none of these'].map(text => readAnswer(install, text))).toEqual([
    '.apk (Android)',
    '.rpm',
    'Lite (.apk / F-Droid)',
    "I don't know",
    'RPM repository',
    'RPM repository',
    undefined,
    undefined,
    undefined,
    undefined,
  ])
  const system = field(true, 'Windows', 'iOS', 'iPadOS')
  expect(['iPadOS 18, windows 11', '#1 and 2', 'os'].map(text => readAnswer(system, text))).toEqual(['Windows, iPadOS', 'Windows, iOS', undefined])
})

it('does not let stray backticks hide a mention', () => {
  expect(issueBody('@a:b.c', 'https://matrix.to', 'a ```\n\n@someone\n\n``` b')).not.toContain('@someone')
})
