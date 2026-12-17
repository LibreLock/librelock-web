/**
 * Renders a note body for the read-only view.
 *
 * Parsing is markdown-it configured exactly like the note editor (see noteMarkdown.ts), so a note
 * reads the same in both: every escape, entity, code span and list marker is interpreted by one
 * parser. Notes are decrypted user content, so raw HTML is never let through (`html: false`
 * escapes it as text), links are limited to http/https/mailto, and every tag and attribute in
 * the output is written by the render rules below.
 */
import type MarkdownIt from 'markdown-it'
import type { Token } from 'markdown-it'

import { createNoteMarkdown } from './noteMarkdown'
import { NOTE_CLASS, NOTE_HEADING_CLASS } from './noteStyles'
import { externalHref } from './url'

const CHECK_BOX =
  'mt-0.5 inline-block h-3.5 w-3.5 shrink-0 rounded-sm border border-gray-400 dark:border-gray-500'
const CHECK_BOX_DONE =
  'mt-0.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border border-gray-500 bg-gray-500'
const CHECK_MARK =
  '<svg viewBox="0 0 24 24" class="h-2.5 w-2.5 text-white" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L19 7" /></svg>'
const CHECKED = `<span aria-hidden="true" class="${CHECK_BOX_DONE}">${CHECK_MARK}</span>`
const UNCHECKED = `<span aria-hidden="true" class="${CHECK_BOX}"></span>`
const DONE_LABEL = 'text-gray-400 dark:text-gray-500 line-through'

function createRenderer(): MarkdownIt {
  const md = createNoteMarkdown()
  const escape = md.utils.escapeHtml

  // Anything that is not a safe external link stays text, the way the editor treats it
  md.validateLink = (url) => externalHref(url) !== ''

  const rules = md.renderer.rules
  const isTaskList = (token: Token) => (token.attrGet('class') ?? '').includes('contains-task-list')
  const isTaskItem = (token: Token) => (token.attrGet('class') ?? '').includes('task-list-item')

  rules.paragraph_open = (tokens, idx) =>
    tokens[idx]!.hidden ? '' : `<p class="${NOTE_CLASS.paragraph}">`
  rules.paragraph_close = (tokens, idx) => (tokens[idx]!.hidden ? '' : '</p>')
  rules.heading_open = (tokens, idx) => {
    const tag = tokens[idx]!.tag
    return `<${tag} class="${NOTE_HEADING_CLASS[Number(tag.slice(1))] ?? ''}">`
  }
  rules.heading_close = (tokens, idx) => `</${tokens[idx]!.tag}>`
  rules.blockquote_open = () => `<blockquote class="${NOTE_CLASS.blockquote}">`
  rules.blockquote_close = () => '</blockquote>'
  rules.hr = () => `<hr class="${NOTE_CLASS.horizontalRule}" />`
  rules.softbreak = () => '<br />'
  rules.hardbreak = () => '<br />'

  rules.bullet_list_open = (tokens, idx) =>
    `<ul class="${isTaskList(tokens[idx]!) ? NOTE_CLASS.taskList : NOTE_CLASS.bulletList}">`
  rules.bullet_list_close = () => '</ul>'
  rules.ordered_list_open = (tokens, idx) => {
    const start = Number(tokens[idx]!.attrGet('start') ?? 1)
    // "3." should still read as 3 rather than restarting the count
    const startAttr = start !== 1 ? ` start="${start}"` : ''
    return `<ol class="${NOTE_CLASS.orderedList}"${startAttr}>`
  }
  rules.ordered_list_close = () => '</ol>'
  rules.list_item_open = (tokens, idx) =>
    isTaskItem(tokens[idx]!) ? `<li class="${NOTE_CLASS.taskItem}">` : '<li>'
  rules.list_item_close = (tokens, idx) => {
    // A task item's label sits in the span its checkbox opened
    let depth = 0
    for (let i = idx - 1; i >= 0; i--) {
      const token = tokens[i]!
      if (token.type === 'list_item_close') depth++
      if (token.type === 'list_item_open') {
        if (depth === 0) return isTaskItem(token) ? '</span></li>' : '</li>'
        depth--
      }
    }
    return '</li>'
  }

  // With html off, the only inline HTML is the task-list plugin's checkbox: draw ours instead,
  // and escape anything else as text
  rules.html_inline = (tokens, idx) => {
    const content = tokens[idx]!.content
    if (!content.includes('task-list-item-checkbox')) return escape(content)
    const checked = /\bchecked=/.test(content)
    return `${checked ? CHECKED : UNCHECKED}<span${checked ? ` class="${DONE_LABEL}"` : ''}>`
  }
  rules.html_block = (tokens, idx) => escape(tokens[idx]!.content)

  rules.code_inline = (tokens, idx) =>
    `<code class="${NOTE_CLASS.code}">${escape(tokens[idx]!.content)}</code>`
  // The editor's code block holds its lines without the final newline; show exactly that
  const codeBlock = (tokens: Token[], idx: number) =>
    `<pre class="${NOTE_CLASS.codeBlock}"><code>${escape(tokens[idx]!.content.replace(/\n$/, ''))}</code></pre>`
  rules.fence = codeBlock
  rules.code_block = codeBlock

  rules.s_open = () => '<del>'
  rules.s_close = () => '</del>'

  rules.link_open = (tokens, idx) => {
    const token = tokens[idx]!
    // An autolink's label is shown in full, never shortened: what the note shows is what it holds
    const href = externalHref(token.attrGet('href'))
    return `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer" class="${NOTE_CLASS.link}">`
  }
  rules.link_close = () => '</a>'

  return md
}

let renderer: MarkdownIt | undefined

export function renderMarkdown(source: string | null | undefined): string {
  if (!source) return ''
  renderer ??= createRenderer()
  return renderer.render(source)
}
