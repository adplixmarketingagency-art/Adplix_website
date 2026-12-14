import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile, spawn } from 'node:child_process'
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { strFromU8, unzipSync } from 'fflate'
import { hashPassword } from '../src/portal/auth.mjs'
import { businessDate } from '../src/portal/domain.mjs'
import { analyticsPresetFilters } from '../portal/analytics-filters.mjs'
import { verifyProfilePhoto } from './portal-photo-browser.mjs'
import { verifyPlanning } from './portal-planning-browser.mjs'

// Isolated synthetic accounts and a private local D1 instance. Never use production credentials here.
if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Run browser verification with Node 22+')
const cli = resolve('node_modules/wrangler/bin/wrangler.js')
const folder = resolve('.portal-local', 'e2e-' + crypto.randomUUID())
const statePath = resolve(folder, 'state')
const base = 'http://127.0.0.1:' + (process.env.PORTAL_E2E_PORT || '8790')
const syntheticPassword = 'Synthetic-browser-temporary-123!'
const changedPassword = 'Synthetic-browser-replacement-456!'
const run = promisify(execFile)
const command = (...args) =>
  run(process.execPath, [cli, ...args], {
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    timeout: 120000,
  })
let worker,
  browser,
  output = ''
const errors = []
const screenshots = resolve('.portal-local/previews')
async function navigate(page, name) {
  await page
    .getByRole('navigation', { name: 'Workspace' })
    .getByRole('link', { name: name === 'Inbox' ? /^Inbox(?: \d+ unread notifications?)?$/ : name, exact: true })
    .click()
}
async function submit(form, name) {
  await form.getByRole('button', { name, exact: true }).click()
}
async function saved(page) {
  await expect(page.locator('#feedback')).toContainText('Saved successfully.')
}
async function saveSyntheticPhoto(page) {
  const photo = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 128
    const context = canvas.getContext('2d')
    context.fillStyle = '#a9352a'
    context.fillRect(0, 0, 128, 128)
    return canvas.toDataURL('image/jpeg', 0.85)
  })
  const session = await (await page.request.get(base + '/api/portal/session')).json()
  const result = await page.request.post(base + '/api/portal/actions', {
    headers: { Origin: base, 'X-CSRF-Token': session.csrfToken },
    data: { type: 'profile.photo', photo },
  })
  assert.equal(result.status(), 200, 'Synthetic photo saved through the real profile action')
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  const snapshot = await (await page.request.get(base + '/api/portal/snapshot')).json()
  assert.equal(snapshot.user.profile.photoDataUrl, photo)
  return photo
}
async function noOverflow(page) {
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    'Document must not overflow horizontally',
  )
}
async function branding(page, variant) {
  const brand = page.locator(`.portal-brand--${variant}`)
  await expect(brand).toBeVisible()
  await expect(brand.locator('.portal-brand-name')).toHaveText('Adplix Media')
  assert.ok(
    await brand.locator('img').evaluate((image) => image.complete && image.naturalWidth > 0),
    'Genuine logo asset must load',
  )
  assert.equal(await brand.locator('img').evaluate((image) => getComputedStyle(image).borderRadius), '50%')
}
const taskCard = (page, title) =>
  page.locator('.task-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
const editorProgress = (page) =>
  page
    .locator('.employee-row')
    .filter({ has: page.locator('.employee-label > span').filter({ hasText: /^Test Editor Employee$/ }) })
async function checkProgress(page, done) {
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  const row = editorProgress(page)
  await expect(row.locator('.employee-label strong')).toHaveText(
    `${done} of 3 completed (${Math.round((done / 3) * 100)}%)`,
  )
  await expect(row.locator('.assignment-slot.filled')).toHaveCount(done)
  await expect(row.locator('.assignment-slot.pending')).toHaveCount(3 - done)
}
async function accessibility(page, name) {
  // Audit the painted state, not a partially recalculated theme or font switch.
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze()
  assert.deepEqual(
    violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      nodes: v.nodes.map((node) => ({ target: node.target, failure: node.failureSummary })),
    })),
    [],
    `${name}: accessibility violations`,
  )
}
function track(page) {
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (/Content Security Policy|violates.*directive|Refused to/.test(message.text())) errors.push(message.text())
  })
}
async function login(page, email, change = false) {
  await page.goto(base + '/portal/')
  const form = page.locator('[data-form="login"]')
  await branding(page, 'auth')
  await form.getByLabel('Email address').fill(email)
  await form.getByLabel('Portal password').fill(syntheticPassword)
  await submit(form, 'Sign in')
  if (change) {
    await expect(page.getByRole('heading', { name: 'Set a new password' })).toBeVisible()
    await branding(page, 'auth')
    const password = page.locator('[data-form="password"]')
    const currentPassword = password.getByLabel('Current password')
    const newPassword = password.getByLabel('New password')
    await currentPassword.fill('Synthetic-incorrect-current-password-789!')
    await newPassword.fill(changedPassword)
    const rejectedChange = page.waitForResponse((response) => response.url().endsWith('/api/portal/password'))
    await submit(password, 'Update password')
    assert.equal((await rejectedChange).status(), 400, 'Incorrect current password is validation, not session expiry')
    await expect(page.locator('#feedback')).toContainText('Current password is incorrect.')
    await expect(password).toBeVisible()
    await expect(page.locator('[data-form="login"]')).toHaveCount(0)
    await expect(currentPassword).toBeFocused()
    await expect(currentPassword).toHaveAttribute('aria-invalid', 'true')
    await expect(newPassword).toHaveValue(changedPassword)
    const stillAuthenticated = await page.request.get(base + '/api/portal/session')
    assert.equal(stillAuthenticated.status(), 200, 'Validation failure retains authenticated session')
    assert.equal((await stillAuthenticated.json()).user.mustChangePassword, true)
    await currentPassword.fill(syntheticPassword)
    await password.getByLabel('New password').fill(changedPassword)
    await submit(password, 'Update password')
    await expect(page.getByRole('navigation', { name: 'Workspace' })).toBeVisible()
    await expect(page.locator('#feedback')).toHaveText('Password changed.')
    const savedSession = await page.request.get(base + '/api/portal/session')
    assert.equal(savedSession.status(), 200)
    assert.equal((await savedSession.json()).user.mustChangePassword, false)
    await page.reload()
    await expect(page.locator('[data-form="login"], .auth [data-form="password"]')).toHaveCount(0)
  }
  await expect(page.getByRole('navigation', { name: 'Workspace' })).toBeVisible()
  await branding(page, 'sidebar')
}

try {
  await readFile('.portal-dist/portal/index.html')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await mkdir(screenshots, { recursive: true })
  await command(
    'd1',
    'migrations',
    'apply',
    'adplix-portal-local',
    '--local',
    '--config',
    'wrangler.portal.toml',
    '--persist-to',
    statePath,
  )
  const account = {
    id: 'browser-admin',
    name: 'Test Admin',
    employeeId: 'TEST-ADMIN',
    email: 'admin@example.test',
    role: 'Admin',
    jobFunctions: [],
    profile: {},
    active: true,
    mustChangePassword: true,
    credentialVersion: 0,
    passwordHash: await hashPassword(syntheticPassword),
    createdAt: new Date().toISOString(),
  }
  const seed = resolve(folder, 'seed.sql')
  await writeFile(
    seed,
    `INSERT INTO portal_records(collection, body) VALUES ('users','${JSON.stringify(account).replaceAll("'", "''")}');`,
    { mode: 0o600 },
  )
  await command(
    'd1',
    'execute',
    'adplix-portal-local',
    '--local',
    '--config',
    'wrangler.portal.toml',
    '--persist-to',
    statePath,
    '--file',
    seed,
  )
  worker = spawn(
    process.execPath,
    [
      cli,
      'dev',
      '--config',
      'wrangler.portal.toml',
      '--local',
      '--port',
      new URL(base).port,
      '--persist-to',
      statePath,
    ],
    { env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  worker.stdout.on('data', (data) => (output += data))
  worker.stderr.on('data', (data) => (output += data))
  let ready = false
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/portal/')
      if (r.status === 200) {
        ready = true
        break
      }
    } catch {
      /* Wait for the local Worker within the bounded startup window. */
    }
    await delay(500)
  }
  assert.ok(ready, 'Local Cloudflare runtime failed to start: ' + output)
  browser = await chromium.launch({ headless: true })
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
  const adminPage = await adminContext.newPage()
  track(adminPage)
  await adminPage.goto(base + '/portal/')
  await expect(adminPage).toHaveTitle('Employee Portal · Adplix Media')
  const manifestPath = await adminPage.locator('link[rel="manifest"]').getAttribute('href')
  assert.match(manifestPath, /^\/(?:portal|assets)\/manifest(?:-[A-Za-z0-9_-]+)?\.webmanifest$/)
  const manifestResponse = await adminPage.request.get(base + manifestPath)
  assert.equal(manifestResponse.status(), 200)
  const installManifest = await manifestResponse.json()
  assert.equal(installManifest.display, 'standalone')
  assert.equal(installManifest.scope, '/portal/')
  await branding(adminPage, 'auth')
  await accessibility(adminPage, 'login')
  await adminPage.setViewportSize({ width: 320, height: 812 })
  await branding(adminPage, 'auth')
  await noOverflow(adminPage)
  await adminPage.screenshot({ path: resolve(screenshots, 'portal-login-mobile.png'), fullPage: true })
  await adminPage.setViewportSize({ width: 1440, height: 1000 })
  await login(adminPage, 'admin@example.test', true)
  await expect(adminPage.getByText('Completed work', { exact: true })).toBeVisible()
  await expect(adminPage.getByRole('button', { name: 'Switch to dark theme', exact: true })).toBeVisible()
  await adminPage.getByRole('button', { name: 'Switch to dark theme', exact: true }).click()
  await expect(adminPage.locator('html')).toHaveAttribute('data-portal-theme', 'dark')
  await expect(adminPage.locator('.identity-meta')).toHaveCSS('color', 'rgb(222, 214, 204)')
  await accessibility(adminPage, 'Admin dark theme')
  await expect(adminPage.getByRole('button', { name: 'Switch to light theme', exact: true })).toBeVisible()
  await adminPage.getByRole('button', { name: 'Switch to light theme', exact: true }).click()
  await expect(adminPage.locator('html')).toHaveAttribute('data-portal-theme', 'light')
  await expect(adminPage.getByRole('button', { name: 'Refresh', exact: true }).locator('svg')).toBeVisible()
  await verifyProfilePhoto(adminPage, screenshots, 'admin')
  const adminPhoto = await saveSyntheticPhoto(adminPage)
  // Mobile install instructions are real DOM coverage, not physical-device push proof.
  const iosContext = await browser.newContext({
    storageState: await adminContext.storageState(),
    viewport: { width: 375, height: 812 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1',
  })
  const iosPage = await iosContext.newPage()
  track(iosPage)
  await iosPage.goto(base + '/portal/#notifications')
  await expect(iosPage.locator('#push-status')).toContainText('Share → Add to Home Screen')
  await expect(iosPage.getByRole('button', { name: 'Enable notifications', exact: true })).toHaveCount(0)
  await noOverflow(iosPage)
  await iosContext.close()
  const applicantContext = await browser.newContext({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' })
  const applicant = await applicantContext.newPage()
  track(applicant)
  for (const [name, email] of [
    ['New Applicant', 'applicant@example.test'],
    ['Rejected Applicant', 'rejected@example.test'],
  ]) {
    await applicant.goto(base + '/portal/')
    await applicant.getByRole('button', { name: 'Register / request access' }).click()
    await branding(applicant, 'auth')
    const form = applicant.locator('[data-form="register"]')
    await form.getByLabel('Full name').fill(name)
    await form.getByLabel('Designation', { exact: true }).fill('Video Editor')
    await form.getByLabel('Email address').fill(email)
    await form.getByLabel('Password (at least 12 characters)', { exact: true }).fill(syntheticPassword)
    await form.getByLabel('Confirm password', { exact: true }).fill(syntheticPassword)
    await accessibility(applicant, 'registration form')
    await submit(form, 'Request access')
    await expect(applicant.getByRole('heading', { name: 'Wait for administrator approval' })).toBeVisible()
    await branding(applicant, 'auth')
    await expect(applicant.getByRole('navigation', { name: 'Workspace' })).toHaveCount(0)
    await applicant.getByRole('button', { name: 'Back to sign in' }).click()
    const signIn = applicant.locator('[data-form="login"]')
    await signIn.getByLabel('Email address').fill(email)
    await signIn.getByLabel('Portal password').fill(syntheticPassword)
    await submit(signIn, 'Sign in')
    await expect(applicant.locator('#feedback')).toContainText('approval required')
    assert.equal(
      (await applicantContext.cookies()).some((cookie) => cookie.name === 'portal_session'),
      false,
    )
  }
  await navigate(adminPage, 'Team')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  const pendingSection = adminPage
    .locator('section')
    .filter({ has: adminPage.getByRole('heading', { name: 'Registration requests', exact: true }) })
  const acceptedRow = pendingSection
    .locator('.list-item')
    .filter({ hasText: 'applicant@example.test' })
    .filter({ hasNotText: 'rejected@example.test' })
  await acceptedRow.getByRole('button', { name: 'Approve', exact: true }).click()
  const approval = adminPage.locator('[data-form="registration-approve"]')
  await approval.getByLabel('Employee ID', { exact: true }).fill('TEST-REG-001')
  await approval.getByLabel('Scripting', { exact: true }).check()
  await approval.getByLabel('video editing', { exact: true }).check()
  await submit(approval, 'Approve registration')
  await saved(adminPage)
  const rejectedRow = pendingSection.locator('.list-item').filter({ hasText: 'rejected@example.test' })
  await rejectedRow.getByRole('button', { name: 'Reject', exact: true }).click()
  await adminPage.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(adminPage.locator('#feedback')).toContainText('Registration rejected.')
  await navigate(adminPage, 'Analytics')
  const newMember = adminPage.getByRole('listitem', { name: 'New Applicant, Employee' })
  const online = newMember.getByRole('img', { name: 'Online' })
  const pollAttendance = async () => {
    const pending = adminPage.waitForResponse(
      (response) =>
        response.url().includes('/api/portal/analytics?') &&
        response.request().headers()['x-portal-live'] === 'attendance',
    )
    await adminPage.evaluate(() => window.dispatchEvent(new Event('focus')))
    assert.equal((await (await pending).json()).liveOnly, true)
  }
  await expect(newMember).toBeVisible()
  await expect(online).toHaveCount(0)
  await applicant.setViewportSize({ width: 1440, height: 1000 })
  await login(applicant, 'applicant@example.test')
  await pollAttendance()
  await expect(online).toBeVisible()
  await expect(applicant.getByRole('link', { name: 'Team', exact: true })).toHaveCount(0)
  await applicant.setViewportSize({ width: 375, height: 812 })
  await accessibility(applicant, 'approved applicant mobile')
  const applicantSession = await (await applicant.request.get(base + '/api/portal/session')).json()
  await applicant.setViewportSize({ width: 1440, height: 1000 })
  await applicant.getByRole('button', { name: 'Sign out' }).click()
  await expect(applicant.locator('[data-form="login"]')).toBeVisible()
  await pollAttendance()
  await expect(online).toHaveCount(0)
  await expect(newMember).toBeVisible()
  await applicantContext.close()
  const adminSession = await (await adminPage.request.get(base + '/api/portal/session')).json()
  const { id, employeeId, email, jobFunctions } = applicantSession.user
  const renamed = await adminPage.request.post(base + '/api/portal/actions', {
    headers: { Origin: base, 'X-CSRF-Token': adminSession.csrfToken },
    data: { type: 'employee.update', id, employeeId, email, jobFunctions, name: 'Approved Applicant' },
  })
  assert.equal(renamed.status(), 200)
  await pollAttendance()
  await expect(adminPage.getByRole('listitem', { name: 'Approved Applicant, Employee' })).toBeVisible()
  await expect(newMember).toHaveCount(0)
  await navigate(adminPage, 'Team')
  for (const [name, employeeId, email, func] of [
    ['Test Editor', 'TEST-001', 'editor@example.test', 'video editing'],
    ['Test Designer', 'TEST-002', 'designer@example.test', 'Canva design'],
  ]) {
    const form = adminPage.locator('[data-form="employee"]')
    await expect(form.getByLabel('Scripting', { exact: true })).toBeVisible()
    await form.getByLabel('Name', { exact: true }).fill(name)
    await form.getByLabel('Employee ID', { exact: true }).fill(employeeId)
    await form.getByLabel('Allowed personal email').fill(email)
    await form.getByLabel('Temporary portal password').fill(syntheticPassword)
    if (name === 'Test Designer') await form.getByLabel(func, { exact: true }).check()
    await submit(form, 'Add employee')
    await saved(adminPage)
  }
  const newAdmin = adminPage.locator('[data-form="admin"]')
  await newAdmin.getByLabel('Name', { exact: true }).fill('Test Ops Admin')
  await newAdmin.getByLabel('Employee ID', { exact: true }).fill('TEST-OPS-ADMIN')
  await newAdmin.getByLabel('Email address').fill('ops@example.test')
  await newAdmin.getByLabel('Temporary portal password').fill(syntheticPassword)
  await submit(newAdmin, 'Add admin')
  await expect(adminPage.locator('#feedback')).toContainText('Admin account created.')
  await navigate(adminPage, 'Clients')
  const client = adminPage.locator('[data-form="client"]')
  await client.getByLabel('Client name').fill('Test Client')
  await client.getByLabel('Service provided').fill('Instagram reels and posters')
  await submit(client, 'Add client')
  await saved(adminPage)
  await navigate(adminPage, 'Assignments')
  for (const [title, employeeName, func] of [
    ['Edit launch reel', 'Test Editor', 'video editing'],
    ['Design campaign poster', 'Test Designer', 'Canva design'],
    ['Edit follow-up reel', 'Test Editor', 'video editing'],
    ['Design launch poster', 'Test Editor', 'Canva design'],
    ['Admin scripting task', 'Test Admin', 'Scripting'],
  ]) {
    const form = adminPage.locator('[data-form="task"]')
    await form.getByLabel('Task title').fill(title)
    await form.getByLabel('Assigned employee / admin', { exact: true }).selectOption({ label: employeeName })
    await expect(
      form.getByLabel('Job function', { exact: true }).getByRole('option', { name: 'Scripting', exact: true }),
    ).toHaveCount(1)
    await expect(
      form.getByLabel('Job function', { exact: true }).getByRole('option', { name: func, exact: true }),
    ).toHaveCount(1)
    const clientSelection = form.getByLabel('Client', { exact: true })
    const clientOption = clientSelection.getByRole('option', { name: /^Test Client · / })
    await expect(clientOption).toHaveCount(1)
    await clientSelection.selectOption(await clientOption.getAttribute('value'))
    await form.getByLabel('Job function', { exact: true }).selectOption(func)
    await form.getByLabel('Deadline · Asia/Kolkata (IST)').fill(businessDate(Date.now() - 86400000) + 'T17:30')
    await submit(form, 'Create task')
    await saved(adminPage)
  }
  await navigate(adminPage, 'Analytics')
  await checkProgress(adminPage, 0)
  const adminProgress = adminPage.locator('.employee-row[aria-label="Test Admin, Admin"]')
  await expect(adminProgress.locator('.assignment-slot.task-type-scripting.pending')).toHaveCount(1)
  await expect(adminProgress.locator('.employee-avatar img')).toHaveAttribute('src', adminPhoto)
  await expect(adminProgress.locator('.employee-name')).toHaveCSS('font-weight', '750')
  await expect(editorProgress(adminPage).locator('.employee-avatar')).toHaveText('TE')
  await expect(editorProgress(adminPage).locator('.employee-avatar')).toHaveAttribute('class', /employee-avatar/)
  await expect(editorProgress(adminPage).locator('.employee-name')).toHaveCSS('font-weight', '750')
  await expect(editorProgress(adminPage)).toContainText("Today's first login")
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-video-editing.pending')).toHaveCount(2)
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-canva-poster.pending')).toHaveCount(1)
  await navigate(adminPage, 'Notes & broadcasts')
  const note = adminPage.locator('[data-form="note"]')
  await expect(note.getByLabel('Test Ops Admin', { exact: true })).toBeVisible()
  await expect(note.getByLabel('Test Ops Admin', { exact: true }).locator('..')).toContainText('Admin')
  await expect(note.getByLabel('Test Editor', { exact: true }).locator('..')).toContainText('Employee')
  await expect(note).toContainText('Leave everyone unselected to send to all active Admins and Employees')
  await note.getByLabel('Note', { exact: true }).fill('Review the brand brief. <img src=x onerror=alert(1)>')
  await note.getByLabel('Test Editor', { exact: true }).check()
  await submit(note, 'Publish note')
  await saved(adminPage)
  await expect(adminPage.locator('section.panel').filter({ hasText: 'Published notes' })).toContainText(
    'From Test Admin · Admin',
  )
  const adminOnlyNote = adminPage.locator('[data-form="note"]')
  await adminOnlyNote.getByLabel('Note', { exact: true }).fill('A private note for the other Admin')
  await adminOnlyNote.getByLabel('Test Ops Admin', { exact: true }).check()
  const targetedNoteRequest = adminPage.waitForRequest(
    (request) => request.url().endsWith('/api/portal/actions') && request.postDataJSON()?.type === 'note.create',
  )
  await submit(adminOnlyNote, 'Publish note')
  const targetedPayload = (await targetedNoteRequest).postDataJSON()
  assert.equal(targetedPayload.recipientIds.length, 1)
  await saved(adminPage)
  const broadcast = adminPage.locator('[data-form="broadcast"]')
  await broadcast.getByLabel('Title', { exact: true }).fill('Production update')
  await broadcast.getByLabel('Message', { exact: true }).fill('Check your assignment before starting work.')
  await submit(broadcast, 'Send to inbox')
  await saved(adminPage)

  const opsContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
  const opsPage = await opsContext.newPage()
  track(opsPage)
  await login(opsPage, 'ops@example.test', true)
  await navigate(opsPage, 'Inbox')
  await expect(opsPage.locator('#inbox-items')).toContainText('A private note for the other Admin')
  await expect(opsPage.locator('#inbox-items')).toContainText('Production update')
  await expect(opsPage.locator('#inbox-items')).not.toContainText('Review the brand brief.')

  const employeeContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
  const employeePage = await employeeContext.newPage()
  track(employeePage)
  await login(employeePage, 'editor@example.test', true)
  await expect(employeePage.getByRole('link', { name: 'Team', exact: true })).toHaveCount(0)
  await navigate(opsPage, 'Time off')
  await expect(opsPage.locator('[data-form="absence-leave"]')).toBeVisible()
  await expect(opsPage.locator('[data-form="absence-permission"]')).toBeVisible()
  await expect(opsPage.getByText('Another active Admin must review your request.', { exact: false })).toHaveCount(2)
  const adminLeaveDate = businessDate(Date.now() + 2 * 86400000)
  const adminLeaveForm = opsPage.locator('[data-form="absence-leave"]')
  await adminLeaveForm.getByLabel('First day').fill(adminLeaveDate)
  await adminLeaveForm.getByLabel('Last day').fill(adminLeaveDate)
  await adminLeaveForm.getByLabel('Reason', { exact: true }).fill('Private Admin leave reason')
  await submit(adminLeaveForm, 'Send leave request')
  await saved(opsPage)
  const adminPermissionForm = opsPage.locator('[data-form="absence-permission"]')
  await adminPermissionForm.getByLabel('Date', { exact: true }).fill(businessDate())
  await adminPermissionForm.getByLabel('From', { exact: true }).fill('10:30')
  await adminPermissionForm.getByLabel('To', { exact: true }).fill('11:30')
  await adminPermissionForm.getByLabel('Reason', { exact: true }).fill('Private Admin permission reason')
  await submit(adminPermissionForm, 'Send permission request')
  await saved(opsPage)
  for (const reason of ['Private Admin leave reason', 'Private Admin permission reason']) {
    const row = opsPage.locator('.list-item').filter({ hasText: reason })
    await expect(row.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0)
    await expect(row.getByRole('button', { name: 'Reject', exact: true })).toHaveCount(0)
    await expect(row).toContainText('Another active Admin must review this request.')
  }
  const opsSnapshotAfterRequest = await (await opsPage.request.get(base + '/api/portal/snapshot')).json()
  assert.equal(
    opsSnapshotAfterRequest.notifications.filter((n) => ['leave-requested', 'permission-requested'].includes(n.kind))
      .length,
    0,
    'Admin requesters do not receive reviewer alerts for their own requests',
  )
  const adminSnapshotAfterRequest = await (await adminPage.request.get(base + '/api/portal/snapshot')).json()
  assert.deepEqual(
    adminSnapshotAfterRequest.notifications
      .filter((n) => ['leave-requested', 'permission-requested'].includes(n.kind))
      .map((n) => n.kind),
    ['leave-requested', 'permission-requested'],
  )
  const adminRequestIds = opsSnapshotAfterRequest.absences
    .filter((item) => item.employeeId === opsSnapshotAfterRequest.user.id)
    .map((item) => item.id)
  assert.equal(adminRequestIds.length, 2)
  const opsSession = await (await opsPage.request.get(base + '/api/portal/session')).json()
  const selfDecision = await opsPage.request.post(base + '/api/portal/actions', {
    headers: { Origin: base, 'X-CSRF-Token': opsSession.csrfToken },
    data: { type: 'absence.decide', id: adminRequestIds[0], status: 'Approved' },
  })
  assert.equal(selfDecision.status(), 409, 'An Admin cannot decide their own request')
  await navigate(adminPage, 'Time off')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  for (const reason of ['Private Admin leave reason', 'Private Admin permission reason']) {
    const row = adminPage.locator('.list-item').filter({ hasText: reason })
    await expect(row).toHaveCount(1)
    await row.getByRole('button', { name: 'Approve', exact: true }).click()
    const decision = adminPage.locator('[data-form="absence-decision"]')
    await decision.getByLabel('Decision note (optional)', { exact: true }).fill('Private Admin decision note')
    await submit(decision, 'Confirm decision')
    await saved(adminPage)
  }
  await navigate(opsPage, 'Inbox')
  await opsPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(opsPage.locator('#inbox-items')).toContainText('Your leave request approved')
  await expect(opsPage.locator('#inbox-items')).toContainText('Your permission request approved')
  await expect(opsPage.locator('#inbox-items')).not.toContainText('Private Admin decision note')
  await expect(opsPage.locator('#inbox-items')).not.toContainText('Private Admin leave reason')
  await expect(opsPage.locator('#inbox-items')).not.toContainText('Private Admin permission reason')
  await navigate(opsPage, 'Time off')
  for (const reason of ['Private Admin leave reason', 'Private Admin permission reason']) {
    const row = opsPage.locator('.list-item').filter({ hasText: reason })
    await expect(row).toContainText('Approved')
    await expect(row).toContainText('Decision: Private Admin decision note')
  }
  const employeeSnapshotBeforeRequests = await (await employeePage.request.get(base + '/api/portal/snapshot')).json()
  assert.equal(employeeSnapshotBeforeRequests.absences.length, 0)
  assert.equal(
    employeeSnapshotBeforeRequests.notifications.filter((n) =>
      ['leave-requested', 'permission-requested'].includes(n.kind),
    ).length,
    0,
    'Employees never receive reviewer alerts for Admin requests',
  )
  await expect(employeePage.locator('.task-card.overdue')).toHaveCount(3)
  assert.equal(await employeePage.locator('.list-item img').count(), 0, 'Untrusted note HTML must stay text')
  await expect(employeePage.locator('.list-item').filter({ hasText: 'Review the brand brief.' })).toContainText(
    'From Test Admin · Admin',
  )
  const inboxLink = employeePage.getByRole('navigation', { name: 'Workspace' }).locator('a[href="#notifications"]')
  const initialUnread = Number(await inboxLink.locator('.inbox-count').textContent())
  assert.ok(initialUnread >= 2)
  await expect(inboxLink).toHaveAccessibleName(`Inbox ${initialUnread} unread notifications`)
  await navigate(employeePage, 'Inbox')
  const inbox = employeePage.locator('#inbox-items')
  await expect(inbox).toBeVisible()
  await expect(inbox.locator('[data-notification-id]').filter({ hasText: 'New note' })).toContainText(
    'From Test Admin · Admin',
  )
  await expect(inbox.locator('[data-notification-id]').filter({ hasText: 'Production update' })).toContainText(
    'From Test Admin · Admin',
  )
  const employeeSnapshot = await (await employeePage.request.get(base + '/api/portal/snapshot')).json()
  assert.ok(
    employeeSnapshot.notificationProfiles.some(
      (person) => person.name === 'Test Admin' && person.photoDataUrl === adminPhoto,
    ),
  )
  assert.ok(!employeeSnapshot.profileGlimpses.some((person) => person.name === 'Test Admin'))
  const sender = inbox
    .locator('[data-notification-id]')
    .filter({ hasText: 'Production update' })
    .locator('.sender-identity .profile-name')
  const senderCard = employeePage.getByRole('dialog', { name: 'Profile of Test Admin', exact: true })
  const senderViewer = employeePage.getByRole('dialog', { name: 'Photo of Test Admin', exact: true })
  await sender.click()
  await expect(senderCard).toBeVisible()
  await expect(senderCard).toContainText('Admin')
  await expect(senderCard).not.toContainText('admin@example.test')
  await expect(senderCard).not.toContainText('Unsaved profile details')
  await expect(senderCard).not.toContainText('phone')
  await senderCard.getByRole('button', { name: 'View profile photo' }).click()
  await expect(senderViewer.locator('img')).toHaveAttribute('src', adminPhoto)
  await senderViewer.getByRole('button', { name: 'Close profile photo' }).click()
  await expect(senderCard.getByRole('button', { name: 'View profile photo' })).toBeFocused()
  await employeePage.keyboard.press('Escape')
  await expect(sender).toBeFocused()
  await sender.hover()
  await expect(senderCard).toBeVisible()
  await employeePage.keyboard.press('Escape')
  await employeePage.waitForTimeout(0)
  await employeePage.getByRole('button', { name: 'Refresh', exact: true }).focus()
  await sender.focus()
  await expect(senderCard).toBeVisible()
  await sender.click()
  await expect(senderCard.getByRole('button', { name: 'View profile photo' })).toBeFocused()
  await navigate(employeePage, 'Overview')
  await expect(senderCard).toHaveCount(0)
  await navigate(employeePage, 'Inbox')
  const touchContext = await browser.newContext({
    storageState: await employeeContext.storageState(),
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  })
  try {
    const touchPage = await touchContext.newPage()
    track(touchPage)
    await touchPage.goto(base + '/portal/#notifications')
    await touchPage
      .locator('[data-notification-id]')
      .filter({ hasText: 'Production update' })
      .locator('.sender-identity .profile-name')
      .tap()
    const touchCard = touchPage.getByRole('dialog', { name: 'Profile of Test Admin' })
    await expect(touchCard).toBeVisible()
    await noOverflow(touchPage)
    await touchCard.getByRole('button', { name: 'View profile photo' }).tap()
    await expect(touchPage.getByRole('dialog', { name: 'Photo of Test Admin' }).locator('img')).toHaveAttribute(
      'src',
      adminPhoto,
    )
    await touchPage.getByRole('button', { name: 'Close profile photo' }).tap()
    await touchCard.getByRole('button', { name: 'Close profile card' }).tap()
    await expect(touchCard).toHaveCount(0)
  } finally {
    await touchContext.close()
  }
  await expect(inbox).not.toContainText('admin@example.test')
  await expect(inbox).not.toContainText('A private note for the other Admin')
  await expect(inbox.locator('.tag').filter({ hasText: 'Note' })).not.toHaveCount(0)
  await expect(inbox.locator('.tag').filter({ hasText: 'Broadcast' })).not.toHaveCount(0)
  const existingItems = await inbox.locator('[data-notification-id]').count()
  await navigate(adminPage, 'Notes & broadcasts')
  const liveNote = adminPage.locator('[data-form="note"]')
  await liveNote.getByLabel('Note', { exact: true }).fill('A note received while the inbox is open')
  await liveNote.getByLabel('Test Editor', { exact: true }).check()
  await submit(liveNote, 'Publish note')
  await saved(adminPage)
  // The ordinary periodic poll updates an already-open page without reload or focus.
  await expect(inbox.locator('[data-notification-id]')).toHaveCount(existingItems + 1, { timeout: 22_000 })
  await expect(inbox).toContainText('A note received while the inbox is open')
  const popup = employeePage.locator('#inbox-popup')
  await expect(popup).toBeVisible()
  await expect(popup).toContainText('From Test Admin · Admin')
  await popup.getByRole('button', { name: 'Dismiss' }).click()
  await expect(popup).toHaveCount(0)
  await employeePage.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(popup).toHaveCount(0)
  await expect(inboxLink.locator('.inbox-count')).toHaveText(String(initialUnread + 1))
  const liveBroadcast = adminPage.locator('[data-form="broadcast"]')
  await liveBroadcast.getByLabel('Title', { exact: true }).fill('Live announcement')
  await liveBroadcast.getByLabel('Message', { exact: true }).fill('Delivered by snapshot polling')
  await submit(liveBroadcast, 'Send to inbox')
  await saved(adminPage)
  await employeePage.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(inbox.locator('[data-notification-id]')).toHaveCount(existingItems + 2)
  await expect(popup).toContainText('Live announcement')
  await popup.getByRole('button', { name: 'Open inbox' }).click()
  await expect(popup).toHaveCount(0)
  await expect(inboxLink.locator('.inbox-count')).toHaveText(String(initialUnread + 2))
  const newItem = inbox.locator('[data-notification-id]').filter({ hasText: 'Live announcement' })
  await expect(newItem).toHaveClass(/unread/)
  await newItem.getByRole('button', { name: 'Mark as read' }).click()
  await expect(newItem).not.toHaveClass(/unread/)
  await expect(inboxLink.locator('.inbox-count')).toHaveText(String(initialUnread + 1))
  await expect(inboxLink).toHaveAccessibleName(`Inbox ${initialUnread + 1} unread notifications`)
  await navigate(employeePage, 'Overview')
  await accessibility(employeePage, 'employee overview')
  await verifyProfilePhoto(employeePage, screenshots, 'employee')
  const daily = employeePage.locator('#daily-status .tag')
  const dailyStatus = await daily.textContent()
  if (dailyStatus === 'Update overdue') await expect(daily).toHaveClass(/tag--overdue/)
  await employeePage.route('**/api/portal/snapshot', async (route) => {
    const response = await route.fetch()
    const snapshot = await response.json()
    snapshot.updateStatus = { status: 'overdue', deadline: `${snapshot.today}T05:30:00.000Z` }
    await route.fulfill({ response, json: snapshot })
  })
  await employeePage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(employeePage.locator('#daily-status .tag')).toHaveText('Update overdue')
  await expect(employeePage.locator('#daily-status .tag')).toHaveClass(/tag--overdue/)
  await accessibility(employeePage, 'daily update overdue state')
  await employeePage.unroute('**/api/portal/snapshot')
  const update = employeePage.locator('[data-form="update"]')
  await update.getByLabel('What are you working on today?').fill('Editing the launch reel and reviewing feedback.')
  await submit(update, 'Submit update')
  await saved(employeePage)
  await navigate(employeePage, 'My tasks')
  const launchTask = taskCard(employeePage, 'Edit launch reel')
  await launchTask.getByRole('button', { name: 'Start task', exact: true }).click()
  await expect(employeePage.locator('#feedback')).toContainText('In-progress')
  await launchTask.getByRole('button', { name: 'Complete task', exact: true }).click()
  await expect(employeePage.locator('#feedback')).toContainText('Completed')
  await navigate(adminPage, 'Analytics')
  await expect(editorProgress(adminPage).locator('.employee-label strong')).toHaveText('1 of 3 completed (33%)')
  await checkProgress(adminPage, 1)
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-video-editing.filled')).toHaveCount(1)
  await adminPage.screenshot({ path: resolve(screenshots, 'analytics-partial-progress.png'), fullPage: true })
  await navigate(adminPage, 'Inbox')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  const completion = adminPage.locator('.list-item').filter({ hasText: 'Task completed: Edit launch reel' })
  await expect(completion).toHaveCount(1)
  await expect(completion).toContainText('waiting for approval')
  await launchTask.getByRole('button', { name: 'Reopen task', exact: true }).click()
  await expect(employeePage.locator('#feedback')).toContainText('In-progress')
  await navigate(adminPage, 'Analytics')
  await checkProgress(adminPage, 0)
  await launchTask.getByRole('button', { name: 'Complete task', exact: true }).click()
  await expect(employeePage.locator('#feedback')).toContainText('Completed')

  await navigate(adminPage, 'Review queue')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await adminPage.getByRole('button', { name: 'Reject', exact: true }).click()
  const rejection = adminPage.locator('[data-form="reject"]')
  await rejection.getByLabel('Feedback (required)').fill('Tighten the opening cut.')
  await submit(rejection, 'Reject and resume task')
  await saved(adminPage)
  await employeePage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await launchTask.getByRole('button', { name: 'Complete task', exact: true }).click()
  await expect(employeePage.locator('#feedback')).toContainText('Completed')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await adminPage.getByRole('button', { name: 'Approve', exact: true }).click()
  const ratingApproval = adminPage.locator('[data-form="approve"]')
  await ratingApproval.getByLabel('Rating (1–5)', { exact: true }).fill('4')
  await ratingApproval.getByLabel('Rating note (optional)', { exact: true }).fill('Synthetic review: clear delivery')
  await submit(ratingApproval, 'Approve task')
  await saved(adminPage)
  await expect(adminPage.getByText('No completed tasks awaiting review.', { exact: true })).toBeVisible()
  await employeePage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(
    employeePage
      .locator('.task-card')
      .filter({ has: employeePage.getByRole('heading', { name: 'Edit launch reel', exact: true }) })
      .locator('.tag'),
  ).toHaveText('Approved')
  await expect(employeePage.locator('.task-rating')).toContainText('4/5')
  await expect(employeePage.getByRole('button', { name: 'Reopen task', exact: true })).toHaveCount(0)
  await navigate(adminPage, 'Analytics')
  await checkProgress(adminPage, 1)
  for (const [index, title] of ['Edit follow-up reel', 'Design launch poster'].entries()) {
    const current = taskCard(employeePage, title)
    await current.getByRole('button', { name: 'Start task', exact: true }).click()
    await expect(employeePage.locator('#feedback')).toContainText('In-progress')
    await checkProgress(adminPage, index + 1)
    await current.getByRole('button', { name: 'Complete task', exact: true }).click()
    await expect(employeePage.locator('#feedback')).toContainText('Completed')
    await checkProgress(adminPage, index + 2)
  }
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-video-editing.filled')).toHaveCount(2)
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-canva-poster.filled')).toHaveCount(1)
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-video-editing').first()).toHaveAttribute(
    'title',
    /Video Editing/,
  )
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-canva-poster').first()).toHaveAttribute(
    'title',
    /Canva Poster/,
  )
  const videoFill = await editorProgress(adminPage)
    .locator('.task-type-video-editing.filled')
    .first()
    .evaluate((node) => getComputedStyle(node).backgroundColor)
  const canvaFill = await editorProgress(adminPage)
    .locator('.task-type-canva-poster.filled')
    .first()
    .evaluate((node) => getComputedStyle(node).backgroundColor)
  assert.notEqual(videoFill, canvaFill, 'Video Editing and Canva Poster must use different colours')
  const completedTimeline = adminPage.getByRole('region', { name: 'Completed over time' })
  const approvedTimeline = adminPage.getByRole('region', { name: 'Approved over time' })
  await expect(completedTimeline.getByRole('img', { name: /Video Editing: 2/ })).toBeVisible()
  await expect(approvedTimeline.getByRole('img', { name: /Video Editing: 1/ })).toBeVisible()
  const progressTimeline = adminPage.getByRole('region', { name: 'Current work pipeline' })
  assert.equal(
    await progressTimeline
      .locator('.progress-segment.task-type-video-editing.progress-filled')
      .first()
      .evaluate((node) => getComputedStyle(node).backgroundColor),
    videoFill,
  )
  assert.equal(
    await progressTimeline
      .locator('.progress-segment.task-type-canva-poster.progress-filled')
      .first()
      .evaluate((node) => getComputedStyle(node).backgroundColor),
    canvaFill,
  )
  await expect(
    progressTimeline.locator('.progress-segment.task-type-video-editing.progress-filled').first(),
  ).toHaveAttribute('title', /Video Editing/)
  await expect(
    progressTimeline.locator('.progress-segment.task-type-canva-poster.progress-filled').first(),
  ).toHaveAttribute('title', /Canva Poster/)
  await expect(adminPage.locator('.progress-segment.progress-open')).toHaveCount(2)
  await navigate(employeePage, 'Team tasks')
  await expect(employeePage.getByRole('heading', { name: 'Design campaign poster' })).toBeVisible()
  await expect(employeePage.getByRole('button', { name: 'Start task', exact: true })).toHaveCount(0)
  const peerName = taskCard(employeePage, 'Design campaign poster').getByRole('button', {
    name: 'Test Designer',
    exact: true,
  })
  await peerName.hover()
  const peerCard = employeePage.getByRole('dialog', { name: 'Profile of Test Designer', exact: true })
  await expect(peerCard).toBeVisible()
  await expect(peerCard).toContainText('Canva design')
  await expect(peerCard).not.toContainText('designer@example.test')
  await expect(peerCard.locator('.profile-glimpse__initials')).toBeVisible()
  await peerCard.hover()
  await employeePage.waitForTimeout(250)
  await expect(peerCard).toBeVisible()
  await employeePage.keyboard.press('Escape')
  await expect(peerName).toBeFocused()
  await peerName.click()
  await expect(peerCard).toBeVisible()
  await navigate(employeePage, 'Time off')
  await expect(peerCard).toHaveCount(0)
  const leave = employeePage.locator('[data-form="absence-leave"]')
  const tomorrow = businessDate(Date.now() + 86400000)
  await leave.getByLabel('First day').fill(tomorrow)
  await leave.getByLabel('Last day').fill(tomorrow)
  await leave.getByLabel('Reason', { exact: true }).fill('Synthetic personal leave')
  await submit(leave, 'Send leave request')
  await saved(employeePage)
  const permission = employeePage.locator('[data-form="absence-permission"]')
  await permission.getByLabel('Date', { exact: true }).fill(businessDate())
  await permission.getByLabel('From', { exact: true }).fill('10:30')
  await permission.getByLabel('To', { exact: true }).fill('11:30')
  await permission.getByLabel('Reason', { exact: true }).fill('Synthetic appointment')
  await submit(permission, 'Send permission request')
  await saved(employeePage)
  await navigate(adminPage, 'Inbox')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(adminPage.locator('#inbox-items .tag').filter({ hasText: /^New leave request$/ })).toHaveCount(2)
  await expect(adminPage.locator('#inbox-items .tag').filter({ hasText: /^New permission request$/ })).toHaveCount(2)
  await expect(adminPage.locator('#inbox-items')).toContainText('From Test Editor · Employee')
  await navigate(adminPage, 'Time off')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  for (let i = 0; i < 2; i++) {
    await adminPage.getByRole('button', { name: 'Approve', exact: true }).first().click()
    await submit(adminPage.locator('[data-form="absence-decision"]'), 'Confirm decision')
    await saved(adminPage)
  }
  await navigate(employeePage, 'Inbox')
  await employeePage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(
    employeePage.locator('#inbox-items .tag').filter({ hasText: /^Your leave request approved$/ }),
  ).toHaveCount(1)
  await expect(
    employeePage.locator('#inbox-items .tag').filter({ hasText: /^Your permission request approved$/ }),
  ).toHaveCount(1)
  await expect(employeePage.getByText('Production update', { exact: true })).toBeVisible()
  await expect(employeePage.locator('#push-status')).toContainText('not configured')
  await navigate(adminPage, 'Analytics')
  const reportingMonth = businessDate().slice(0, 7)
  const reportingYear = reportingMonth.slice(0, 4)
  const analyticsFilters = adminPage.locator('form[data-form="filters"]')
  await expect(adminPage.getByRole('heading', { name: 'Team summary', exact: true })).toBeVisible()
  await analyticsFilters.getByLabel('Reporting period', { exact: true }).selectOption('month')
  await analyticsFilters.getByLabel('Month', { exact: true }).fill(reportingMonth)
  await analyticsFilters.getByLabel('Team member', { exact: true }).selectOption({ label: 'Test Editor · Employee' })
  const selectedEmployeeId = await analyticsFilters.getByLabel('Team member', { exact: true }).inputValue()
  const monthRequest = adminPage.waitForRequest(
    (request) =>
      request.url().includes('/api/portal/analytics?') &&
      request.url().includes(`month=${reportingMonth}`) &&
      request.url().includes('employeeId='),
  )
  await analyticsFilters.getByRole('button', { name: 'Apply filters', exact: true }).click()
  await monthRequest
  await expect(adminPage.locator('form[data-form="filters"] .fine')).toContainText(`Month: ${reportingMonth}`)
  await expect(adminPage.locator('form[data-form="filters"] .fine')).toContainText('Team member: Test Editor')
  await expect(
    adminPage
      .getByRole('list', { name: 'Current task status and attendance by team member' })
      .locator(':scope > .employee-row'),
  ).toHaveCount(1)
  await expect(
    adminPage.getByRole('list', { name: 'Current task status and attendance by team member' }),
  ).toContainText('Test Editor')
  const [monthDownload, monthExport] = await Promise.all([
    adminPage.waitForEvent('download'),
    adminPage.waitForRequest(
      (request) =>
        request.url().includes('/api/portal/export?') &&
        request.url().includes(`month=${reportingMonth}`) &&
        request.url().includes('employeeId='),
    ),
    adminPage.locator('[data-action="export"]').click(),
  ])
  assert.ok(monthDownload.suggestedFilename().endsWith('.xlsx'))
  assert.equal(new URL(monthExport.url()).searchParams.get('employeeId'), selectedEmployeeId)
  const quickFilters = adminPage.getByRole('group', { name: 'Quick chart date filters' })
  await expect(quickFilters).toBeVisible()
  for (const [preset, label] of [
    ['24h', '24 hours'],
    ['3d', '3 days'],
    ['5d', '5 days'],
    ['7d', '7 days'],
    ['month', '1 month'],
  ]) {
    const quick = analyticsPresetFilters(preset, businessDate())
    const quickRequest = adminPage.waitForRequest((request) => {
      const url = request.url()
      return (
        url.includes('/api/portal/analytics?') &&
        (quick.period === 'month'
          ? url.includes(`month=${quick.month}`)
          : url.includes(`from=${quick.from}`) && url.includes(`to=${quick.to}`)) &&
        url.includes('employeeId=')
      )
    })
    await quickFilters.getByRole('button', { name: label, exact: true }).click()
    await quickRequest
    await expect(quickFilters.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'true')
  }
  await analyticsFilters.getByLabel('Reporting period', { exact: true }).selectOption('year')
  await analyticsFilters.getByLabel('Year', { exact: true }).fill(reportingYear)
  const yearRequest = adminPage.waitForRequest(
    (request) =>
      request.url().includes('/api/portal/analytics?') &&
      request.url().includes(`year=${reportingYear}`) &&
      !request.url().includes('month='),
  )
  await analyticsFilters.getByRole('button', { name: 'Apply filters', exact: true }).click()
  await yearRequest
  await expect(adminPage.locator('form[data-form="filters"] .fine')).toContainText(`Year: ${reportingYear}`)
  await expect(adminPage.locator('form[data-form="filters"] [name="employeeId"]')).toHaveValue(selectedEmployeeId)
  await expect(adminPage.getByRole('heading', { name: 'Team attendance & work', exact: true })).toBeVisible()
  await expect(
    adminPage
      .getByRole('list', { name: 'Current task status and attendance by team member' })
      .locator(':scope > .employee-row'),
  ).not.toHaveCount(0)
  await expect(editorProgress(adminPage).locator('.employee-label strong')).toHaveText('3 of 3 completed (100%)')
  await analyticsFilters.getByLabel('Job function', { exact: true }).selectOption('video editing')
  await analyticsFilters.getByRole('button', { name: 'Apply filters', exact: true }).click()
  await expect(editorProgress(adminPage).locator('.employee-label strong')).toHaveText('2 of 2 completed (100%)')
  await expect(editorProgress(adminPage).locator('.assignment-slot.task-type-canva-poster')).toHaveCount(0)
  await expect(
    adminPage.getByRole('region', { name: 'Completed over time' }).getByRole('img', { name: /Video Editing: 2/ }),
  ).toBeVisible()
  await analyticsFilters.getByLabel('Job function', { exact: true }).selectOption('')
  await analyticsFilters.getByRole('button', { name: 'Apply filters', exact: true }).click()
  await expect(editorProgress(adminPage).locator('.employee-label strong')).toHaveText('3 of 3 completed (100%)')
  await adminPage.getByText('View current pipeline table', { exact: true }).click()
  await expect(adminPage.getByRole('cell', { name: /Video Editing: 2\/2 · Canva Poster: 1\/1/ })).toBeVisible()
  await accessibility(adminPage, 'Admin analytics')
  const [download] = await Promise.all([
    adminPage.waitForEvent('download'),
    adminPage.getByRole('button', { name: 'Download Excel', exact: true }).click(),
  ])
  await download.saveAs(resolve(folder, 'report.xlsx'))
  const workbook = unzipSync(new Uint8Array(await readFile(resolve(folder, 'report.xlsx'))))
  assert.equal(Object.keys(workbook).filter((p) => /worksheets\/sheet\d.xml$/.test(p)).length, 6)
  assert.match(strFromU8(workbook['xl/worksheets/sheet2.xml']), /<c r="C1"[^>]*>.*?Role<\/t>/)
  await adminPage.screenshot({ path: resolve(screenshots, 'admin-analytics.png'), fullPage: true })
  await adminPage.setViewportSize({ width: 375, height: 812 })
  await noOverflow(adminPage)
  const firstAttendanceRow = adminPage.locator('.employee-row').first()
  assert.ok(
    (await firstAttendanceRow.locator('.employee-label').boundingBox()).height < 120,
    'Mobile Analytics row should stay compact',
  )
  await accessibility(adminPage, 'Admin mobile category analytics')
  await adminPage.screenshot({ path: resolve(screenshots, 'admin-analytics-mobile.png'), fullPage: true })
  await adminPage.setViewportSize({ width: 812, height: 375 })
  await noOverflow(adminPage)
  await adminPage.setViewportSize({ width: 1440, height: 1000 })
  await analyticsFilters.getByLabel('Team member', { exact: true }).selectOption({ label: 'Test Admin · Admin' })
  await analyticsFilters.getByRole('button', { name: 'Apply filters', exact: true }).click()
  await expect(analyticsFilters.locator('.fine')).toContainText('Team member: Test Admin')
  await analyticsFilters.getByLabel('Job function', { exact: true }).selectOption('Scripting')
  await analyticsFilters.getByRole('button', { name: 'Apply filters', exact: true }).click()
  await expect(analyticsFilters.locator('.fine')).toContainText('Function: Scripting')
  const adminRow = adminPage.getByRole('listitem', { name: 'Test Admin, Admin' })
  await expect(adminRow.locator('.assignment-slot.task-type-scripting.pending')).toHaveCount(1)
  await expect(adminRow).toContainText("Today's first login")
  await expect(adminRow).toContainText('logged today')
  const [adminDownload] = await Promise.all([
    adminPage.waitForEvent('download'),
    adminPage.getByRole('button', { name: 'Download Excel', exact: true }).click(),
  ])
  await adminDownload.saveAs(resolve(folder, 'admin-report.xlsx'))
  const adminWorkbook = unzipSync(new Uint8Array(await readFile(resolve(folder, 'admin-report.xlsx'))))
  const adminSheet = strFromU8(adminWorkbook['xl/worksheets/sheet2.xml'])
  assert.match(adminSheet, /<c r="C2"[^>]*>.*?Admin<\/t>/)
  assert.match(adminSheet, /<c r="E2"><v>[1-9]\d*<\/v><\/c>/)
  assert.match(adminSheet, /<c r="F2"><v>\d+<\/v><\/c>/)
  const scriptingTasksSheet = strFromU8(adminWorkbook['xl/worksheets/sheet3.xml'])
  assert.match(scriptingTasksSheet, /Admin scripting task<\/t>/)
  assert.match(scriptingTasksSheet, /<c r="E2"[^>]*>.*?Scripting<\/t>/)
  await navigate(employeePage, 'Overview')
  await employeePage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await employeePage.screenshot({ path: resolve(screenshots, 'employee-desktop.png'), fullPage: true })
  await employeePage.setViewportSize({ width: 375, height: 812 })
  await noOverflow(employeePage)
  await employeePage.getByRole('button', { name: 'Open menu', exact: true }).click()
  await expect(employeePage.getByRole('button', { name: 'Close menu' })).toBeVisible()
  await branding(employeePage, 'sidebar')
  assert.ok(
    await employeePage.locator('.side-brand').evaluate((node) => node.scrollWidth <= node.clientWidth),
    'Sidebar branding and close button must fit together',
  )
  await employeePage.keyboard.press('Escape')
  await expect(employeePage.getByRole('button', { name: 'Open menu', exact: true })).toBeFocused()
  await accessibility(employeePage, 'employee mobile')
  await employeePage.screenshot({ path: resolve(screenshots, 'employee-mobile.png'), fullPage: true })
  await employeePage.setViewportSize({ width: 812, height: 375 })
  await noOverflow(employeePage)
  await employeePage.setViewportSize({ width: 768, height: 1024 })
  await noOverflow(employeePage)
  await employeePage.setViewportSize({ width: 1440, height: 1000 })
  await verifyPlanning({ adminPage, employeePage, navigate, accessibility, noOverflow })
  await navigate(employeePage, 'Time off')
  const rejectedLeave = employeePage.locator('[data-form="absence-leave"]')
  await rejectedLeave.getByLabel('First day').fill(tomorrow)
  await rejectedLeave.getByLabel('Last day').fill(tomorrow)
  await rejectedLeave.getByLabel('Reason', { exact: true }).fill('Synthetic rejected leave')
  await submit(rejectedLeave, 'Send leave request')
  await saved(employeePage)
  const rejectedPermission = employeePage.locator('[data-form="absence-permission"]')
  await rejectedPermission.getByLabel('Date', { exact: true }).fill(businessDate())
  await rejectedPermission.getByLabel('From', { exact: true }).fill('13:30')
  await rejectedPermission.getByLabel('To', { exact: true }).fill('14:00')
  await rejectedPermission.getByLabel('Reason', { exact: true }).fill('Synthetic rejected permission')
  await submit(rejectedPermission, 'Send permission request')
  await saved(employeePage)
  await navigate(adminPage, 'Time off')
  await adminPage.getByRole('button', { name: 'Refresh', exact: true }).click()
  for (const reason of ['Synthetic rejected leave', 'Synthetic rejected permission']) {
    await adminPage.locator('.list-item').filter({ hasText: reason }).getByRole('button', { name: 'Reject' }).click()
    await submit(adminPage.locator('[data-form="absence-decision"]'), 'Confirm decision')
    await saved(adminPage)
  }
  await navigate(employeePage, 'Inbox')
  await employeePage.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(
    employeePage.locator('#inbox-items .tag').filter({ hasText: /^Your leave request rejected$/ }),
  ).toHaveCount(1)
  await expect(
    employeePage.locator('#inbox-items .tag').filter({ hasText: /^Your permission request rejected$/ }),
  ).toHaveCount(1)
  await navigate(adminPage, 'Team')
  const adminAccounts = adminPage
    .locator('section.panel')
    .filter({ has: adminPage.getByRole('heading', { name: 'Admin accounts', exact: true }) })
  const selfAdmin = adminAccounts.locator('.list-item').filter({ hasText: 'admin@example.test' })
  await expect(selfAdmin.getByRole('button', { name: 'Reset password' })).toHaveCount(0)
  await expect(selfAdmin.getByRole('link', { name: 'Change password' })).toHaveAttribute('href', '#profile')
  const opsRow = () => adminAccounts.locator('.list-item').filter({ hasText: 'ops@example.test' })
  await opsRow().getByRole('button', { name: 'Reset password' }).click()
  const adminReset = adminPage.locator('[data-form="reset"]')
  await expect(adminPage.getByRole('dialog')).toContainText('does not activate an inactive account')
  await adminReset.getByLabel('Replacement temporary password').fill(syntheticPassword)
  const adminResetRequest = adminPage.waitForRequest(
    (request) =>
      request.url().endsWith('/api/portal/actions') && request.postDataJSON()?.type === 'admin.resetPassword',
  )
  await submit(adminReset, 'Reset password')
  assert.equal((await adminResetRequest).postDataJSON().password, syntheticPassword)
  await saved(adminPage)
  assert.equal(
    (await opsPage.request.get(base + '/api/portal/session')).status(),
    401,
    'Admin reset invalidates the existing session',
  )
  await opsRow().getByRole('button', { name: 'Deactivate' }).click()
  await adminPage.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click()
  await expect(adminPage.locator('#feedback')).toContainText('Admin account deactivated.')
  await expect(opsRow()).toContainText('Inactive')
  await opsRow().getByRole('button', { name: 'Reset password' }).click()
  await adminPage.locator('[data-form="reset"]').getByLabel('Replacement temporary password').fill(syntheticPassword)
  await submit(adminPage.locator('[data-form="reset"]'), 'Reset password')
  await saved(adminPage)
  await expect(opsRow()).toContainText('Inactive')
  await opsRow().getByRole('button', { name: 'Reactivate' }).click()
  await expect(adminPage.getByRole('dialog')).toContainText('Restore Test Ops Admin’s Admin access?')
  await adminPage.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click()
  await expect(adminPage.locator('#feedback')).toContainText('Admin reactivated.')
  await expect(opsRow()).toContainText('Active')
  const opsRestored = await browser.newContext()
  await login(await opsRestored.newPage(), 'ops@example.test', true)
  await opsRestored.close()
  const employeeAccounts = adminPage
    .locator('section.panel')
    .filter({ has: adminPage.getByRole('heading', { name: 'Employees', exact: true }) })
  const designerRow = () => employeeAccounts.locator('.list-item').filter({ hasText: 'designer@example.test' })
  await designerRow().getByRole('button', { name: 'Deactivate' }).click()
  await adminPage.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click()
  await expect(adminPage.locator('#feedback')).toContainText('Employee deactivated.')
  await designerRow().getByRole('button', { name: 'Reset password' }).click()
  await adminPage.locator('[data-form="reset"]').getByLabel('Replacement temporary password').fill(syntheticPassword)
  const employeeResetRequest = adminPage.waitForRequest(
    (request) =>
      request.url().endsWith('/api/portal/actions') && request.postDataJSON()?.type === 'employee.resetPassword',
  )
  await submit(adminPage.locator('[data-form="reset"]'), 'Reset password')
  await employeeResetRequest
  await saved(adminPage)
  await expect(designerRow()).toContainText('Inactive')
  await designerRow().getByRole('button', { name: 'Reactivate' }).click()
  await expect(adminPage.getByRole('dialog')).toContainText('Restore Test Designer’s Employee access?')
  await adminPage.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click()
  await expect(adminPage.locator('#feedback')).toContainText('Employee reactivated.')
  await expect(designerRow()).toContainText('Active')
  await opsContext.close()
  assert.deepEqual(errors, [], 'No uncaught JS or CSP errors')
  const sw = await fetch(base + '/portal/sw.js')
  assert.equal(sw.status, 200)
  assert.ok(sw.headers.get('content-security-policy').includes("worker-src 'self'"))
  console.info(
    'Browser delivery check passed: real local D1, Admin/Employee workflows, Excel, desktop/mobile, accessibility and CSP.',
  )
} finally {
  await browser?.close()
  worker?.kill('SIGTERM')
  if (worker && worker.exitCode === null)
    await Promise.race([new Promise((resolve) => worker.once('exit', resolve)), delay(5000)])
  await rm(folder, { recursive: true, force: true })
}
