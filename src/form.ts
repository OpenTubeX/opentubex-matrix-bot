import { parse } from 'yaml'
import { describe } from './http'

export interface Field {
  type: 'text' | 'dropdown' | 'checkboxes'
  label: string
  description: string
  placeholder: string
  required: boolean
  multiple: boolean
  options: { label: string; required: boolean }[]
  // The language of the code block that holds the answer, if it belongs in one.
  code?: string
}

export interface Form {
  type?: string
  fields: Field[]
}

export interface Answer {
  event: string
  // Index into the form's fields, or `done`.
  field: number
  value: string
}

// Marks that the reporter does not want to answer the remaining optional questions.
export const done = -1

interface Template {
  type?: string
  body: {
    type: string
    attributes?: {
      label?: string
      description?: string
      placeholder?: string
      value?: string
      render?: string
      multiple?: boolean
      options?: (string | { label: string; required?: boolean })[]
    }
    validations?: { required?: boolean }
  }[]
}

export class InvalidForm extends Error {}

// Reads a GitHub issue form.
export function parseForm(source: string): Form {
  try {
    return readForm(parse(source) as Template)
  } catch (error) {
    throw new InvalidForm(`Could not read the issue form: ${describe(error)}`)
  }
}

function readForm({ type, body }: Template): Form {
  const fields = body.flatMap(({ type, attributes, validations }): Field[] => {
    if (type === 'markdown' || !attributes?.label) return []
    const options = (attributes.options ?? []).map(option =>
      typeof option === 'object' ? { label: option.label, required: option.required ?? false } : { label: String(option), required: false },
    )
    return [
      {
        type: type === 'dropdown' || type === 'checkboxes' ? type : 'text',
        label: attributes.label,
        description: attributes.description?.trim() ?? '',
        placeholder: attributes.placeholder?.trimEnd() ?? '',
        required: validations?.required ?? options.some(option => option.required),
        multiple: attributes.multiple ?? false,
        options,
        // Templates also ask for code by prefilling an empty code block.
        code: attributes.render ?? /^```(\w*)\s*```$/.exec(attributes.value?.trim() ?? '')?.[1],
      },
    ]
  })
  return { type, fields }
}

// The text after a command answers the first question that needs a description.
export function descriptionField(fields: Field[]) {
  return fields.findIndex(field => field.required && field.type === 'text')
}

// Required questions come first, so the optional ones can be skipped together.
export function nextField(fields: Field[], answers: Answer[]) {
  const open = [...fields.keys()].filter(index => !answers.some(answer => answer.field === index))
  const required = open.find(index => fields[index].required)
  return required ?? (answers.some(answer => answer.field === done) ? undefined : open[0])
}

export function hint(field: Field) {
  if (field.type === 'checkboxes') {
    return field.required ? 'Reply `yes` if all of this is true, or `cancel` to stop.' : 'Reply `yes` if this is true, or `skip`.'
  }
  const choose = field.multiple ? 'Reply with one or more numbers or names, like `1, 3`.' : 'Reply with a number or a name.'
  const how = field.type === 'dropdown' ? choose : field.code === undefined ? '' : 'Send the text as it is or attach the file. I add the backticks.'
  const need = field.required ? (how ? '' : 'This question needs an answer.') : 'Reply `skip` to leave it out, or `done` to file the report now.'
  return [how, need].filter(Boolean).join(' ')
}

// Writes the Markdown of a question.
export function question(fields: Field[], index: number, first: boolean) {
  const field = fields[index]
  const group = fields.filter(other => other.required === field.required)
  const position = group.indexOf(field) + 1
  return [
    first && 'I will ask you the questions from our GitHub form, then post your report publicly on GitHub with your Matrix ID. Answer in this thread. Edit an answer to correct it, or reply `cancel` to stop.',
    !field.required && position === 1 && 'That is everything the report needs. The remaining questions are optional. If you stop here, I file the report after a day.',
    `**${field.label}** (${field.required ? '' : 'optional, '}${position}/${group.length})`,
    field.description,
    field.placeholder && field.placeholder.replace(/^/gm, '> '),
    field.options.map(({ label }, option) => `${option + 1}. ${label}`).join('\n'),
    hint(field),
  ]
    .filter(Boolean)
    .join('\n\n')
}

// Ignores case and punctuation, so "apk" and "builtin" find ".apk" and "Built-in".
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

// Finds an option by its number, or by the closest kind of match that fits only one name.
function findOption(names: string[], part: string) {
  if (/^\d+$/.test(part)) return names[Number(part) - 1] === undefined ? undefined : Number(part) - 1
  const matches = [
    (name: string) => name === part,
    (name: string) => name.startsWith(part),
    (name: string) => name.includes(part),
    // "Windows 11" for "Windows"
    (name: string) => part.includes(name),
  ]
  for (const match of matches) {
    const found = names.flatMap((name, index) => (match(name) ? [index] : []))
    if (found.length === 1) return found[0]
  }
}

function pick({ options, multiple }: Field, text: string) {
  const names = options.map(option => plain(option.label))
  const parts = /^[\d\s#.,;&+]+$/.test(text) ? (text.match(/\d+/g) ?? []) : text.split(/[,;\n]|\band\b/i).map(plain).filter(Boolean)
  const picked = new Set(parts.map(part => findOption(names, part)))
  if (!picked.size || picked.has(undefined) || (picked.size > 1 && !multiple)) return
  return options.filter((_, index) => picked.has(index)).map(option => option.label).join(', ')
}

function checklist({ options }: Field, checked: boolean) {
  return options.map(({ label }) => `- [${checked ? 'x' : ' '}] ${label}`).join('\n')
}

// Returns the Markdown for the issue, or undefined if the form does not accept the answer.
export function readAnswer(field: Field, text: string) {
  if (/^!?skip$/i.test(text)) return field.required ? undefined : ''
  if (field.type === 'checkboxes') {
    if (/^(y|yes|yep|yeah|ok|okay)[.!]*$/i.test(text)) return checklist(field, true)
    return /^(n|no|nope)[.!]*$/i.test(text) && !field.required ? '' : undefined
  }
  if (field.type === 'dropdown') return pick(field, text)
  return field.code === undefined || text.includes('```') ? text : `\`\`\`${field.code}\n${text}\n\`\`\``
}

// Lays the answers out like a form submitted on GitHub, which the issue automation reads.
export function report(fields: Field[], answers: Answer[]) {
  return fields
    .map((field, index) => {
      const values = answers.filter(answer => answer.field === index && answer.value).map(answer => answer.value)
      const empty = field.type === 'checkboxes' ? checklist(field, false) : '_No response_'
      return `### ${field.label}\n\n${values.join('\n\n') || empty}`
    })
    .join('\n\n')
}
