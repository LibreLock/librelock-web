/**
 * Turns the note editor's document into the Markdown that is stored, encrypted and exported.
 *
 * Notes hold secrets (passwords, keys, recovery codes), so the one rule is: what is stored must
 * read back as exactly what the user typed, character for character. Every save is checked by
 * parsing the result back and comparing it with the document, and the first of five ways of
 * writing it that passes is kept:
 *
 *   1. plain     - text as typed, no backslashes. `F]@6&V]` is stored as `F]@6&V]`.
 *   2. lineStart - plain, plus a backslash before a line's first character when it would start
 *                  a heading, quote or list (`> key`, `1) key`).
 *   3. light     - only the characters that would turn into formatting (`*`, `_`, a leading
 *                  `#`...) get a backslash.
 *   4. escaped   - the usual Markdown escaping, for text that would otherwise read as syntax,
 *                  such as a literal `*word*`.
 *   5. strict    - every ASCII punctuation character backslash-escaped. Always literal in
 *                  CommonMark; the fallback for whatever the other two get wrong.
 */
import { createDocument, type Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import MarkdownIt from 'markdown-it'
import { MarkdownSerializerState } from 'prosemirror-markdown'

/** Whitespace in a note is content: never let the HTML parser collapse it. */
export const NOTE_PARSE_OPTIONS = { preserveWhitespace: 'full' } as const

type Mode = 'plain' | 'lineStart' | 'light' | 'escaped' | 'strict'

type MarkdownStorage = {
  markdown: {
    serializer: { nodes: Record<string, unknown>; marks: Record<string, unknown> }
    parser: { parse: (content: string) => string }
  }
}

type ParentNode = { childCount: number; child: (index: number) => { type: { name: string } } }
type TextState = { text: (text: string, escape?: boolean) => void }

// The state class is public at runtime but typed as internal; tiptap-markdown builds it the same way
const SerializerState = MarkdownSerializerState as unknown as new (
  nodes: Record<string, unknown>,
  marks: Record<string, unknown>,
  options: { hardBreakNodeName: string },
) => { renderContent: (doc: unknown) => void; out: string }

// `&` only means something to Markdown when it starts a character reference that really decodes
// (`&amp;`, `&#39;`); `&zq;` is just text and stays as typed
const ENTITY_LIKE = /&(#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|[a-zA-Z][a-zA-Z0-9]{0,31};)/g
const { unescapeAll } = new MarkdownIt().utils
const escapeEntities = (text: string) =>
  text.replace(ENTITY_LIKE, (match, rest: string) =>
    unescapeAll(match) === match ? match : `&amp;${rest}`,
  )
const ASCII_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g

const asEntity = (char: string) => `&#${char.codePointAt(0)};`

/**
 * Markdown drops spaces at the start and end of a line and reads a leading tab as a code block.
 * Writing those as character references keeps text like `  key\t` exact.
 */
const startsLine = (parent: ParentNode, index: number) =>
  index === 0 || parent.child(index - 1).type.name === 'hardBreak'

// The characters that turn into formatting in the middle of a line. `[`, `]`, `<`, `>` and `&`
// only matter in rarer combinations (a whole link), which the escaped form covers
const INLINE_SYNTAX = /[\\*_`~]/g

/**
 * The fewest escapes that usually suffice: inline formatting characters, the first character of
 * a line when it can start a block (`#`, `>`, `-`, `+`, `=`, `|`, `~`, `[`), and the `.` or `)` of a line
 * that starts like a numbered item.
 */
function lightEscape(text: string, lineStart: boolean, inline = true): string {
  let out = inline ? text.replace(INLINE_SYNTAX, '\\$&') : text
  if (lineStart) {
    out = out.replace(/^(\d+)([.)])/, '$1\\$2')
    // Heading, quote, list, setext underline, table, fence and link-reference markers
    if (/^[#>\-+=|~[]/.test(out)) out = `\\${out}`
  }
  return out
}

function protectWhitespace(text: string, parent: ParentNode, index: number): string {
  const lineStart = startsLine(parent, index)
  const lineEnd =
    index === parent.childCount - 1 || parent.child(index + 1).type.name === 'hardBreak'
  let out = text.replace(/\t/g, '&#9;')
  if (lineStart) out = out.replace(/^[ \u00a0]+/, (run) => [...run].map(asEntity).join(''))
  if (lineEnd) out = out.replace(/[ \u00a0]+$/, (run) => [...run].map(asEntity).join(''))
  return out
}

function writeText(mode: Mode, state: TextState, text: string, parent: ParentNode, index: number) {
  if (mode === 'strict') {
    state.text(protectWhitespace(text.replace(ASCII_PUNCTUATION, '\\$&'), parent, index), false)
    return
  }
  let out = escapeEntities(text)
  if (mode === 'lineStart' || mode === 'light') {
    const escaped = lightEscape(out, startsLine(parent, index), mode === 'light')
    state.text(protectWhitespace(escaped, parent, index), false)
    return
  }
  if (mode === 'escaped') out = out.replace(/</g, '&lt;').replace(/>/g, '&gt;')
  state.text(protectWhitespace(out, parent, index), mode === 'escaped')
}

function serialize(editor: Editor, mode: Mode, doc: ProseMirrorNode = editor.state.doc): string {
  const { serializer } = (editor.storage as unknown as MarkdownStorage).markdown
  const nodes = {
    ...serializer.nodes,
    text: (state: TextState, node: { text?: string }, parent: ParentNode, index: number) =>
      writeText(mode, state, node.text ?? '', parent, index),
  }
  const state = new SerializerState(nodes, serializer.marks, { hardBreakNodeName: 'hardBreak' })
  state.renderContent(doc)
  return state.out
}

type Json = ReturnType<ProseMirrorNode['toJSON']>

/**
 * A document without what is layout rather than content and has no Markdown form: a line break
 * at the very end of a block, and the empty paragraph the editor keeps after a final list or
 * quote so there is somewhere to type. Text is never touched.
 */
export function layoutFree(node: Json): Json {
  if (!node.content) return node
  let content: Json[] = node.content.map(layoutFree)
  while (content.at(-1)?.type === 'hardBreak') content = content.slice(0, -1)
  if (node.type === 'doc') {
    while (
      content.length > 1 &&
      content.at(-1)?.type === 'paragraph' &&
      !content.at(-1)?.content?.length
    ) {
      content = content.slice(0, -1)
    }
  }
  return { ...node, content }
}

/** Opens Markdown the way the editor does when a saved note is loaded. */
export function parseNote(editor: Editor, markdown: string): ProseMirrorNode {
  const { parser } = (editor.storage as unknown as MarkdownStorage).markdown
  return createDocument(parser.parse(markdown), editor.schema, NOTE_PARSE_OPTIONS)
}

const sameContent = (a: ProseMirrorNode, b: ProseMirrorNode) =>
  JSON.stringify(layoutFree(a.toJSON())) === JSON.stringify(layoutFree(b.toJSON()))

// A few things the editor allows have no Markdown form at all:
//  - emphasis where CommonMark will not close it: `*(1)*k` is not italic, because a closing `*`
//    between punctuation and a letter does not count
//  - a line break inside a heading (Shift+Enter in a heading)
//  - a link whose address cannot be written down, e.g. one autodetected from pasted junk
// For those the note is simplified step by step until it can be written exactly. The text is
// never part of the simplification: formatting may be lost, characters never.
const EMPHASIS = ['bold', 'italic', 'strike']

function mapNode(doc: ProseMirrorNode, fn: (node: Json) => Json): ProseMirrorNode {
  const walk = (node: Json): Json => {
    const mapped = fn({ ...node })
    if (mapped.content) mapped.content = mapped.content.map(walk)
    return mapped
  }
  return doc.type.schema.nodeFromJSON(walk(doc.toJSON()))
}

function dropMarks(node: Json, drop: (type: string) => boolean): Json {
  if (!node.marks) return node
  const marks = node.marks.filter((mark: { type: string }) => !drop(mark.type))
  const out = { ...node, marks }
  if (!marks.length) delete out.marks
  return out
}

const withoutEmphasis = (doc: ProseMirrorNode) =>
  mapNode(doc, (node) => dropMarks(node, (type) => EMPHASIS.includes(type)))

/** No inline formatting at all, and a heading with line breaks becomes one heading per line. */
function plainText(doc: ProseMirrorNode): ProseMirrorNode {
  const unmarked = mapNode(doc, (node) => dropMarks(node, () => true))
  const json = unmarked.toJSON() as Json
  const split = (node: Json): Json => {
    if (!node.content) return node
    const content: Json[] = []
    for (const child of node.content.map(split)) {
      if (child.type !== 'heading' || !child.content?.some((n: Json) => n.type === 'hardBreak')) {
        content.push(child)
        continue
      }
      let line: Json[] = []
      for (const inline of [...child.content, { type: 'hardBreak' }]) {
        if (inline.type !== 'hardBreak') {
          line.push(inline)
          continue
        }
        if (line.length) content.push({ ...child, content: line })
        line = []
      }
    }
    return { ...node, content }
  }
  return doc.type.schema.nodeFromJSON(split(json))
}

/**
 * The note as Markdown, verified to read back as the editor's document. `simplified` says how
 * much formatting had to go for that: 0 none, 1 emphasis, 2 all inline formatting.
 */
export function serializeNote(editor: Editor): { markdown: string; simplified: 0 | 1 | 2 } {
  const doc = editor.state.doc
  const exact = verified(editor, doc)
  if (exact !== null) return { markdown: exact, simplified: 0 }
  const noEmphasis = withoutEmphasis(doc)
  const lighter = verified(editor, noEmphasis)
  if (lighter !== null) return { markdown: lighter, simplified: 1 }
  const plain = plainText(doc)
  return { markdown: verified(editor, plain) ?? serialize(editor, 'strict', plain), simplified: 2 }
}

export const noteMarkdown = (editor: Editor) => serializeNote(editor).markdown

/** The first way of writing `doc` that reads back as exactly `doc`, if any does. */
function verified(editor: Editor, doc: ProseMirrorNode): string | null {
  for (const mode of ['plain', 'lineStart', 'light', 'escaped', 'strict'] as const) {
    const markdown = serialize(editor, mode, doc)
    try {
      if (sameContent(parseNote(editor, markdown), doc)) return markdown
    } catch {
      // Try the next, safer form
    }
  }
  return null
}
