/**
 * The one Markdown dialect notes are written in.
 *
 * The note editor (tiptap-markdown) and the read-only view both parse notes with markdown-it,
 * configured here, so the two can never read the same note differently. Notes hold secrets: a
 * view that disagreed with the editor about one backslash would show the wrong password.
 */
import MarkdownIt from 'markdown-it'
import taskLists from 'markdown-it-task-lists'

/** The options tiptap-markdown is given in NoteEditor.vue; the view must use the same ones. */
export const NOTE_MARKDOWN_OPTIONS = { html: false, linkify: false, breaks: true } as const

const CONFIGURED = Symbol('librelock-note-markdown')

/**
 * Syntax the editor has no node for is turned off, so it stays plain text in both places instead
 * of the editor silently dropping the characters (a pasted `a | b` table lost its pipes).
 * Safe to call on every parse: it only configures an instance once.
 */
export function configureNoteMarkdown(md: MarkdownIt): MarkdownIt {
  const flagged = md as MarkdownIt & { [CONFIGURED]?: boolean }
  if (flagged[CONFIGURED]) return md
  flagged[CONFIGURED] = true

  md.disable(['table', 'image'])

  // The task-list plugin removes `[ ]` but leaves the space after it, which would become a
  // leading space in the item's text now that the editor keeps whitespace
  md.core.ruler.push('librelock-task-item-space', (state) => {
    for (const token of state.tokens) {
      const first = token.type === 'inline' ? token.children?.[0] : undefined
      const text = token.children?.[1]
      if (
        !first ||
        first.type !== 'html_inline' ||
        !first.content.includes('task-list-item-checkbox')
      )
        continue
      if (text?.type === 'text' && text.content.startsWith(' '))
        text.content = text.content.slice(1)
    }
    return false
  })
  return md
}

/** A parser for the read-only view, identical to the editor's. */
export function createNoteMarkdown(): MarkdownIt {
  const md = new MarkdownIt(NOTE_MARKDOWN_OPTIONS)
  md.use(taskLists)
  return configureNoteMarkdown(md)
}
