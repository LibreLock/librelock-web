/**
 * Randomized round-trip tests for notes.
 *
 * A note goes editor -> Markdown (stored, encrypted, exported) -> editor or read-only view. Any
 * text the user can put in the editor must come back out of both unchanged: notes hold secrets.
 * Every run is seeded, so a failure prints the seed and the exact document that broke.
 *
 * FUZZ_RUNS=20000 npx vitest run src/components/NoteEditor.fuzz.spec.ts  for a long run.
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import NoteEditor from './NoteEditor.vue'
import type { Editor } from '@tiptap/core'

import { renderMarkdown } from '@/services/markdown'
import { layoutFree, noteMarkdown, serializeNote } from '@/services/noteSerializer'

const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } })
  .process.env
const RUNS = Number(env.FUZZ_RUNS || 40)
const SEED = Number(env.FUZZ_SEED || 0x5eed)

// ---------------------------------------------------------------------------------------------
// Seeded randomness

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Rng = () => number
const int = (rng: Rng, min: number, max: number) => min + Math.floor(rng() * (max - min + 1))
const pick = <T>(rng: Rng, items: ArrayLike<T>): T => items[Math.floor(rng() * items.length)]!

// The password generator's exact alphabet, all printable ASCII, and the characters Markdown,
// HTML and entities care about, weighted so the dangerous ones show up often
const GENERATOR =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()_+-=[]{}|;:,.<>?'
const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('')
const MARKDOWN = '\\`*_{}[]()#+-.!~|<>&;:"\'=^$%@?/'
const UNICODE = ['é', 'ß', 'Ж', '中', '🔑', '👨‍👩‍👧', '\u00a0', '\u200b', '\u2028', '½', '„', '’']
const TOKENS = [
  '&amp;',
  '&lt;',
  '&gt;',
  '&#39;',
  '&#x41;',
  '&nbsp;',
  '&copy;',
  '&bogus;',
  '&',
  '&;',
  '\\',
  '\\\\',
  '\\`',
  '\\]',
  '`',
  '``',
  '```',
  '~~~',
  '**',
  '__',
  '~~',
  '*',
  '_',
  '[x]',
  '[ ]',
  '[a](b)',
  '[a](https://x.y)',
  '<https://x.y>',
  '<b>',
  '</b>',
  '<!--',
  '-->',
  '# ',
  '## ',
  '> ',
  '- ',
  '+ ',
  '* ',
  '1. ',
  '1) ',
  '---',
  '***',
  '___',
  '|',
  ' | ',
  'http://example.com',
  'mailto:a@b.c',
  'javascript:alert(1)',
  '\t',
  '  ',
  '!',
]

function randomText(rng: Rng, maxLen = 24): string {
  const len = int(rng, 1, maxLen)
  let out = ''
  while (out.length < len) {
    const r = rng()
    if (r < 0.3) out += pick(rng, GENERATOR)
    else if (r < 0.5) out += pick(rng, ASCII)
    else if (r < 0.7) out += pick(rng, MARKDOWN)
    else if (r < 0.9) out += pick(rng, TOKENS)
    else out += pick(rng, UNICODE)
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Random documents in the editor's own schema

type Json = {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: Json[]
  content?: Json[]
}

const MARKS = ['bold', 'italic', 'strike', 'code', 'link'] as const

function randomInline(rng: Rng, allowMarks: boolean): Json[] {
  const nodes: Json[] = []
  const count = int(rng, 1, 4)
  for (let i = 0; i < count; i++) {
    if (i > 0 && rng() < 0.1) {
      nodes.push({ type: 'hardBreak' })
      continue
    }
    const node: Json = { type: 'text', text: randomText(rng) }
    if (allowMarks && rng() < 0.35) {
      const mark = pick(rng, MARKS)
      node.marks = [
        mark === 'link'
          ? {
              type: 'link',
              attrs: { href: pick(rng, ['https://example.com/a_b', 'mailto:x@y.z']) },
            }
          : { type: mark },
      ]
    }
    nodes.push(node)
  }
  return nodes
}

const paragraph = (rng: Rng, marks = true): Json => ({
  type: 'paragraph',
  content: randomInline(rng, marks),
})

function randomBlock(rng: Rng): Json {
  const kind = pick(rng, ['p', 'p', 'p', 'h', 'ul', 'ol', 'task', 'quote', 'code'] as const)
  switch (kind) {
    case 'p':
      return paragraph(rng)
    case 'h':
      return { type: 'heading', attrs: { level: int(rng, 1, 3) }, content: randomInline(rng, true) }
    case 'ul':
    case 'ol':
      return {
        type: kind === 'ul' ? 'bulletList' : 'orderedList',
        content: Array.from({ length: int(rng, 1, 3) }, () => ({
          type: 'listItem',
          content: [paragraph(rng)],
        })),
      }
    case 'task':
      return {
        type: 'taskList',
        content: Array.from({ length: int(rng, 1, 3) }, () => ({
          type: 'taskItem',
          attrs: { checked: rng() < 0.5 },
          content: [paragraph(rng)],
        })),
      }
    case 'quote':
      return { type: 'blockquote', content: [paragraph(rng)] }
    case 'code': {
      const lines = Array.from({ length: int(rng, 1, 3) }, () => randomText(rng, 30))
      return { type: 'codeBlock', content: [{ type: 'text', text: lines.join('\n') }] }
    }
  }
}

function randomDoc(rng: Rng): Json {
  return { type: 'doc', content: Array.from({ length: int(rng, 1, 4) }, () => randomBlock(rng)) }
}

// ---------------------------------------------------------------------------------------------
// Harness

type EditorHandle = {
  getJSON: () => Json
  getText: () => string
  commands: { setContent: (content: unknown, options?: { emitUpdate?: boolean }) => boolean }
}

let wrapper: ReturnType<typeof mount>
let editor: EditorHandle

function editorOf(mounted: ReturnType<typeof mount>): EditorHandle {
  const state = (mounted.vm as unknown as { $: { setupState: Record<string, unknown> } }).$
    .setupState
  const candidate = state.editor as { value?: unknown }
  return ('value' in candidate ? candidate.value : candidate) as EditorHandle
}

beforeAll(async () => {
  // jsdom has no ClipboardEvent; ProseMirror's pasteText builds one
  globalThis.ClipboardEvent ??= class extends Event {
    clipboardData = null
  } as unknown as typeof ClipboardEvent
  wrapper = mount(NoteEditor, { props: { modelValue: '' }, attachTo: document.body })
  await flushPromises()
  editor = editorOf(wrapper)
})

afterAll(() => wrapper.unmount())

function lastEmit(): string {
  const events = wrapper.emitted('update:modelValue') as unknown[][] | undefined
  return (events?.at(-1)?.[0] ?? '') as string
}

/** Load a document, let the editor save it, then open what it saved in a fresh editor, the way
 *  a saved note is opened again, and save that once more. */
async function roundTrip(doc: Json) {
  editor.commands.setContent(doc, { emitUpdate: true })
  await flushPromises()
  const before = layoutFree(editor.getJSON())
  const stored = lastEmit()
  const { simplified } = serializeNote(editor as unknown as Editor)
  const reopened = mount(NoteEditor, { props: { modelValue: stored } })
  await flushPromises()
  const reopenedEditor = editorOf(reopened)
  const after = layoutFree(reopenedEditor.getJSON())
  const storedAgain = noteMarkdown(reopenedEditor as unknown as Editor)
  reopened.unmount()
  return { before, stored, after, storedAgain, simplified }
}

/** Every character of text the document holds, in order, the way a reader sees it. */
function textOf(node: Json): string {
  if (node.type === 'text') return node.text ?? ''
  return (node.content ?? []).map(textOf).join('')
}

const EMPHASIS = ['bold', 'italic', 'strike']
function withoutEmphasis(node: Json): Json {
  const marks = node.marks?.filter((mark) => !EMPHASIS.includes(mark.type))
  const out: Json = { ...node, content: node.content?.map(withoutEmphasis) }
  if (!node.content) delete out.content
  if (marks?.length) out.marks = marks
  else delete out.marks
  return out
}

/** Merge adjacent text nodes with the same marks, the way ProseMirror normalizes them. */
function normalized(node: Json): Json {
  if (!node.content) return node
  const content: Json[] = []
  for (const child of node.content.map(normalized)) {
    const last = content.at(-1)
    if (
      last?.type === 'text' &&
      child.type === 'text' &&
      JSON.stringify(last.marks) === JSON.stringify(child.marks)
    ) {
      content[content.length - 1] = { ...last, text: (last.text ?? '') + (child.text ?? '') }
    } else content.push(child)
  }
  return { ...node, content }
}

function viewerText(markdown: string): string {
  const el = document.createElement('div')
  el.innerHTML = renderMarkdown(markdown)
  return el.textContent ?? ''
}

function report(seed: number, doc: Json, stored: string) {
  return `seed ${seed}\nstored:\n${JSON.stringify(stored)}\ndoc:\n${JSON.stringify(doc)}`
}

/** The guarantees every save has to keep. Returns how much formatting had to go (0 = none). */
function checkRoundTrip(seed: number, result: Awaited<ReturnType<typeof roundTrip>>): number {
  const { before, stored, after, storedAgain, simplified } = result
  const ctx = report(seed, before, stored)
  // 1. Not one character gained, lost or changed, in the editor or in the read-only view
  expect(textOf(after), ctx).toBe(textOf(before))
  expect(viewerText(stored), ctx).toBe(textOf(before))
  // 2. Saving an opened note again changes nothing, so notes do not drift edit after edit. (After
  //    a last-resort simplification the second save may pick an equivalent spelling instead)
  if (simplified < 2) expect(storedAgain, ctx).toBe(stored)
  expect(viewerText(storedAgain), ctx).toBe(textOf(before))
  // 3. Structure and formatting survive exactly, unless the serializer reports it could not
  //    write them down (emphasis CommonMark will not close, a line break inside a heading)
  if (simplified === 0) expect(after, ctx).toEqual(before)
  if (simplified === 1) expect(normalized(after), ctx).toEqual(normalized(withoutEmphasis(before)))
  return simplified
}

// ---------------------------------------------------------------------------------------------

describe('note round trip (fuzzed)', () => {
  it(`keeps plain secrets byte-exact (${RUNS} runs)`, async () => {
    for (let run = 0; run < RUNS; run++) {
      const seed = SEED + run
      const secret = randomText(mulberry32(seed), 64)
      const doc = {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: secret }] }],
      }
      const result = await roundTrip(doc)
      expect(textOf(result.before)).toBe(secret)
      expect(checkRoundTrip(seed, result)).toBe(0)
    }
  }, 600_000)

  it(`stores generated passwords exactly as generated (${RUNS * 4} runs)`, async () => {
    let escaped = 0
    for (let run = 0; run < RUNS * 4; run++) {
      const seed = SEED * 7 + run
      const rng = mulberry32(seed)
      const password = Array.from({ length: int(rng, 8, 64) }, () => pick(rng, GENERATOR)).join('')
      const doc = {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: password }] }],
      }
      const result = await roundTrip(doc)
      expect(checkRoundTrip(seed, result)).toBe(0)
      if (result.stored !== password) escaped++
    }
    // Only a password that reads as Markdown on its own (`*ab*` inside it, a leading `>`) needs escapes
    // in storage; it still reads back exactly. Make sure that stays the rare exception
    expect(escaped / (RUNS * 4)).toBeLessThan(0.08)
  }, 600_000)

  it(`round-trips random formatted documents (${RUNS} runs)`, async () => {
    let dropped = 0
    for (let run = 0; run < RUNS; run++) {
      const seed = SEED * 13 + run
      if (checkRoundTrip(seed, await roundTrip(randomDoc(mulberry32(seed)))) > 1) dropped++
    }
    // These documents are adversarial (emphasis around random punctuation), so emphasis is
    // dropped often; dropping all formatting must stay rare. Text was never lost either way
    // (the generator puts line breaks inside headings and links around random punctuation)
    expect(dropped / RUNS).toBeLessThan(0.25)
  }, 600_000)

  it(`pastes text exactly as copied, with no formatting guessed (${RUNS} runs)`, async () => {
    const view = (
      editor as unknown as {
        view: { pasteText: (text: string, event?: ClipboardEvent) => boolean }
      }
    ).view
    for (let run = 0; run < RUNS; run++) {
      const seed = SEED * 17 + run
      const rng = mulberry32(seed)
      // A pasted password or key, starting with list/heading/quote markers half the time
      const marker =
        rng() < 0.5
          ? pick(rng, ['1) ', '1. ', '- ', '* ', '+ ', '# ', '> ', '[ ] ', '```', '    '])
          : ''
      const pasted = (marker + randomText(rng, 64)).replace(/[\n\u2028]/g, '')
      editor.commands.setContent(
        { type: 'doc', content: [{ type: 'paragraph' }] },
        { emitUpdate: false },
      )
      // A real paste event, so every extension's paste handler sees what a browser hands it
      const clipboardData = { getData: (type: string) => (type === 'text/plain' ? pasted : '') }
      view.pasteText(pasted, { clipboardData } as unknown as ClipboardEvent)
      await flushPromises()
      const ctx = report(seed, editor.getJSON(), lastEmit())
      expect(editor.getText(), ctx).toBe(pasted)
      expect(JSON.stringify(editor.getJSON()), ctx).not.toContain('"marks"')
      expect(viewerText(lastEmit()), ctx).toBe(pasted)
      // and it survives being saved and opened again
      checkRoundTrip(seed, await roundTrip(editor.getJSON()))
    }
  }, 600_000)
})
