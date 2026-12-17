/**
 * Secrets survive the real app byte for byte: typed, pasted, saved, reloaded, shown, copied and
 * exported. Runs against a live instance with a throwaway account:
 *
 *   E2E_BASE_URL=http://localhost:14077 npx playwright test e2e/note-fidelity.spec.ts --project=chromium
 *
 * It registers a new user, so point it only at a disposable database.
 */
import { expect, test, type Page } from '@playwright/test'

// What broke: the user's generated password, and everything Markdown, HTML or entities care about
const SECRETS = [
  'F]@6$D}()IQZ&V]f!+iG',
  '!@#$%^&*()_+-=[]{}|;:,.<>?',
  'a*b*c and **x** and _y_ and ~~z~~',
  'back\\slash \\] \\* \\\\ end\\',
  'test password `pass` and ``x``',
  '[not a link](https://example.com) <https://example.com>',
  '<b>not html</b> &amp; &lt; &#39; &bogus; &',
  '> not a quote',
  '1) not a list',
  '# not a heading',
  '- not a bullet',
  '  two leading spaces and two trailing  ',
  'double  space\tand tab',
  'unicode é 中 🔑 👨‍👩‍👧 ½',
  '[x] not a task',
]

// One fixed account: a personal instance takes a single user, so later runs log in instead
const ACCOUNT = { username: 'fidelity-e2e', password: 'Correct-horse-battery-9' }
const RUN = Date.now().toString(36)

async function signIn(page: Page) {
  await page.goto('/register')
  const username = page.locator('input[autocomplete="username"]')
  if (await username.isVisible({ timeout: 5_000 }).catch(() => false)) {
    await username.fill(ACCOUNT.username)
    const passwords = page.locator('input[autocomplete="new-password"]')
    await passwords.nth(0).fill(ACCOUNT.password)
    await passwords.nth(1).fill(ACCOUNT.password)
    await page.getByRole('button', { name: 'Create account' }).click()
  } else {
    await page.goto('/login')
    await page.locator('input[autocomplete="username"]').fill(ACCOUNT.username)
    await page.locator('input[autocomplete="current-password"]').fill(ACCOUNT.password)
    await page.locator('input[autocomplete="current-password"]').press('Enter')
  }
  await expect(page).not.toHaveURL(/register|login/, { timeout: 30_000 })
}

const noteEditor = (page: Page) => page.locator('.ProseMirror[aria-label="Notes"]')

async function clipboard(page: Page) {
  return page.evaluate(() => navigator.clipboard.readText())
}

async function pasteInto(page: Page, text: string) {
  await page.evaluate((value) => navigator.clipboard.writeText(value), text)
  await page.keyboard.press('ControlOrMeta+V')
}

/** Creates a password entry whose password is `secret` and whose note holds it too. */
async function createEntry(page: Page, name: string, secret: string, how: 'paste' | 'type') {
  await page.goto('/vault/new?type=password')
  await page.locator('input[type="text"]').first().fill(name)
  const password = page.locator('input[autocomplete="new-password"]')
  if (how === 'type') await password.pressSequentially(secret)
  else {
    await password.click()
    await pasteInto(page, secret)
  }
  await noteEditor(page).click()
  if (how === 'type') await page.keyboard.type(secret)
  else await pasteInto(page, secret)
  await page.getByRole('button', { name: /Save entry/ }).click()
  await expect(page).not.toHaveURL(/\/new/, { timeout: 15_000 })
}

/** Opens the entry's edit form from the passwords list. */
async function openEdit(page: Page, name: string) {
  await page.goto('/passwords')
  await page.getByText(name, { exact: true }).first().click()
  await page
    .getByRole('link', { name: /Edit/ })
    .or(page.getByRole('button', { name: /^Edit/ }))
    .first()
    .click()
  await expect(page.locator('input[autocomplete="new-password"]')).toBeVisible()
}

test.describe.configure({ mode: 'serial' })
// Never wait forever on a missing element
test.use({ actionTimeout: 15_000, headless: true })

test('secrets survive save, reload, view, copy and export exactly', async ({ page, context }) => {
  test.setTimeout(10 * 60_000)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await signIn(page)

  // Typing triggers the editor's Markdown shortcuts (`*x*` -> italic) on purpose, the way the
  // user sees it happen; secrets that contain shortcut syntax are only pasted
  const typeable = (s: string) => !/[*_~`]|^[#>\-1[]/.test(s)

  const entries: { name: string; secret: string }[] = []
  for (const [index, secret] of SECRETS.entries()) {
    for (const how of ['paste', 'type'] as const) {
      if (how === 'type' && !typeable(secret)) continue
      const name = `fid-${RUN}-${index}-${how}`
      await createEntry(page, name, secret, how)
      entries.push({ name, secret })
    }
  }

  for (const { name, secret } of entries) {
    await page.reload()
    await openEdit(page, name)
    const ctx = `${name}: ${JSON.stringify(secret)}`

    // The password field holds exactly what was typed or pasted
    await expect(page.locator('input[autocomplete="new-password"]'), ctx).toHaveValue(secret)

    // The note opens with exactly the same text
    const editorText = await noteEditor(page).evaluate((el) => (el as HTMLElement).innerText)
    expect(editorText.replace(/\n$/, ''), ctx).toBe(secret)

    // Copying from the note editor gives the text, not Markdown
    await noteEditor(page).click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('ControlOrMeta+C')
    expect(await clipboard(page), ctx).toBe(secret)

    // Copy button next to the password
    await page.getByRole('button', { name: 'Copy password' }).click()
    expect(await clipboard(page), ctx).toBe(secret)
  }

  // The read-only view shows the note exactly, spaces included
  for (const { name, secret } of entries) {
    await page.goto('/passwords')
    await page.getByText(name, { exact: true }).first().click()
    const note = page
      .locator('.whitespace-pre-wrap')
      .filter({ hasText: secret.trim().slice(0, 6) })
      .first()
    await expect(note, name).toBeVisible()
    expect(await note.evaluate((el) => el.textContent), name).toBe(secret)
    // and copying it by selection gives the same characters back
    await note.evaluate((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await page.keyboard.press('ControlOrMeta+C')
    expect((await clipboard(page)).replace(/\n$/, ''), name).toBe(secret)
  }

  // A plain-text export carries every password exactly; notes are Markdown that reads back exactly
  await page.goto('/settings')
  await page
    .getByRole('button', { name: /Export/ })
    .or(page.getByRole('tab', { name: /Export/ }))
    .first()
    .click()
  const protect = page.getByRole('switch').first()
  if ((await protect.getAttribute('aria-checked')) === 'true') await protect.click()
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export vault' }).click()
  const download = await downloadPromise
  const path = await download.path()
  const { readFileSync } = await import('node:fs')
  const file = JSON.parse(readFileSync(path!, 'utf8')) as unknown
  const all = JSON.stringify(file)
  for (const { name, secret } of entries) {
    const entry = findEntry(file, name)
    expect(entry, `${name} in export: ${all.slice(0, 200)}`).toBeTruthy()
    expect(entry!.password, name).toBe(secret)
    // Rendered by the app's own view, the exported note is the secret
    const shown = await page.evaluate(async (markdown) => {
      const { renderMarkdown } = await import('/src/services/markdown.ts')
      const el = document.createElement('div')
      el.innerHTML = renderMarkdown(markdown)
      return el.textContent
    }, entry!.notes)
    expect(shown, name).toBe(secret)
  }
})

type Exported = { name?: string; password?: string; notes?: string }
function findEntry(value: unknown, name: string): Exported | undefined {
  if (!value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEntry(item, name)
      if (found) return found
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  if (record.name === name) return record as Exported
  for (const child of Object.values(record)) {
    const found = findEntry(child, name)
    if (found) return found
  }
  return undefined
}
