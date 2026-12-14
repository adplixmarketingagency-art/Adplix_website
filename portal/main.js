import { gsap } from 'gsap'
import '@fontsource-variable/geist/wght.css'
import './styles.css'
import './brand.css'
import './analytics-charts.css'
import './ui.css'
import './planning.css'
import './profile-glimpse.css'
import './photo-crop.css'
import { portalBrand } from './brand.mjs'
import { employeeChart, trendChart as renderTrendChart } from './analytics-charts.mjs'
import { analyticsPresetFilters } from './analytics-filters.mjs'
import { parseJsonResponse } from './http.mjs'
import { dailyStatusDisplay } from './daily-status.mjs'
import { sortTasks, taskStateClass, tasksForView } from './task-presentation.mjs'
import { sortNewest } from './list-sorting.mjs'
import { groupTasksByMonth, planningSignature, shiftMonth } from './planning.mjs'
import { renderCalendar, renderAssignmentGroups } from './planning-view.mjs'
import { preparePhoto, PROFILE_PHOTO_SIZE, savedPhotoFile } from './photo.mjs'
import { cropPhoto } from './photo-crop-dialog.mjs'
import { serverOffset, todayLoginDayChanged } from './today-login.mjs'
import { profileName, safeProfilePhoto, installProfileGlimpses } from './profile-glimpse.mjs'
import { createInboxTracker } from './inbox.mjs'
import {
  devicePushGuidance,
  enableDevicePush,
  disableDevicePush,
  pushTestMessage,
  applicationServerKey,
  matchesApplicationServerKey,
} from './push.mjs'

const root = document.querySelector('#app')
const API = '/api/portal'
const PORTAL_THEME_KEY = 'adplix-portal-theme'
const savedTheme = (() => {
  try {
    return localStorage.getItem(PORTAL_THEME_KEY) === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
})()
const state = {
  user: null,
  csrf: '',
  snapshot: null,
  view: '',
  calendarMonth: null,
  calendarDate: null,
  calendarFilters: {},
  calendarSummary: '',
  assignmentMonth: 'all',
  busy: false,
  drawer: false,
  navScrollTop: 0,
  photo: undefined,
  photoFile: null,
  photoCrop: { zoom: 1, x: 0.5, y: 0.5 },
  photoNotice: '',
  photoBusy: false,
  photoToken: 0,
  analytics: null,
  analyticsSequence: 0,
  analyticsQuickRange: '',
  serverOffset: 0,
  filters: {},
  push: null,
  message: '',
  error: '',
  notificationPopup: null,
  theme: savedTheme,
}
let photoCropController = null
let snapshotPolling = false
let inboxPopupTimer = null
const inboxTracker = createInboxTracker()
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  )
const arr = (value) => (Array.isArray(value) ? value : [])
const unreadCount = (notifications) => arr(notifications).filter((item) => !item.readAt).length
const senderIdentity = (sender) => {
  if (!sender || typeof sender.name !== 'string' || !sender.name.trim()) return ''
  const role = sender.role === 'Admin' || sender.role === 'Employee' ? ` · ${esc(sender.role)}` : ''
  return `From ${esc(sender.name)}${role}`
}
const profileFor = (id) => arr(state.snapshot?.profileGlimpses).find((person) => String(person.id) === String(id))
// Sender profiles are scoped to messages delivered to this account. They must
// never feed the ordinary team-name lookup above.
const senderProfileFor = (sender) => {
  if (!sender || sender.id == null || !sender.name) return null
  const delivered = arr(state.snapshot?.notifications).some((item) => String(item.sender?.id) === String(sender.id))
  if (!delivered) return null
  return (
    arr(state.snapshot?.notificationProfiles).find(
      (person) => person && String(person.id) === String(sender.id) && person.name === sender.name,
    ) || null
  )
}
const inboxSender = (sender) => {
  if (!sender || typeof sender.name !== 'string' || !sender.name.trim()) return ''
  const profile = senderProfileFor(sender)
  const role = sender.role === 'Admin' || sender.role === 'Employee' ? ` · ${esc(sender.role)}` : ''
  return `From ${profile ? profileName(profile.id, sender.name) : esc(sender.name)}${role}`
}
const noteAuthor = (note) =>
  note.author ||
  profileFor(note.authorId) ||
  arr(state.snapshot?.notifications).find((item) => String(item.sender?.id) === String(note.authorId))?.sender
const personName = (person, fallback = '') => {
  const visible = person && profileFor(person.id)
  return visible ? profileName(visible.id, visible.name) : esc(fallback)
}
const glimpses = installProfileGlimpses({
  root,
  getProfiles: () => [
    ...arr(state.snapshot?.profileGlimpses),
    ...arr(state.snapshot?.notificationProfiles).filter(
      (person) => !profileFor(person?.id) && senderProfileFor(person),
    ),
  ],
})
const admin = () => state.user?.role === 'Admin'
const adminViews = ['team', 'clients', 'admin-tasks', 'reviews', 'notes', 'analytics']
const permittedView = (name) => (!admin() && adminViews.includes(name) ? 'dashboard' : name)
const svgIcon = (name) => {
  const icons = {
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>',
    close:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>',
    refresh:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8.1 8.1 0 0 0-14.9-3.7L3 10"/><path d="M3 4v6h6"/><path d="M4 13a8.1 8.1 0 0 0 14.9 3.7L21 14"/><path d="M21 20v-6h-6"/></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 15.3A8.5 8.5 0 0 1 8.7 3.5 8.5 8.5 0 1 0 20.5 15.3Z"/></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3.5"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  }
  return icons[name] || icons.close
}
const kolkataISO = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new Error('Enter a valid Asia/Kolkata date and time.')
  const iso = new Date(`${value}:00+05:30`)
  if (Number.isNaN(iso.getTime())) throw new Error('Enter a valid Asia/Kolkata date and time.')
  return iso.toISOString()
}
const kolkataInput = (value) =>
  value
    ? new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .format(new Date(value))
        .replace(' ', 'T')
    : ''
const duration = (value) =>
  `${Math.floor((Number(value) || 0) / 3600)}h ${Math.floor(((Number(value) || 0) % 3600) / 60)}m`
const serviceTypeLabel = (value) =>
  ({ videos: 'Videos', posters: 'Posters', both: 'Videos + posters', video: 'Videos', poster: 'Posters' })[value] ||
  'Videos + posters'
const NOTIFICATION_TYPE_LABELS = Object.freeze({
  note: 'Note',
  broadcast: 'Broadcast',
  'task-assigned': 'New task assigned',
  'task-updated': 'Task updated',
  'absence-updated': 'Time-off request updated',
  'leave-requested': 'New leave request',
  'permission-requested': 'New permission request',
  'leave-approved': 'Your leave request approved',
  'leave-rejected': 'Your leave request rejected',
  'permission-approved': 'Your permission request approved',
  'permission-rejected': 'Your permission request rejected',
  'task-completed': 'Task completed',
  'task-approved': 'Your task approved',
  'task-revision': 'Task needs revision',
  'task-deadline': 'Task deadline changed',
  'task-overdue-alert': 'Overdue alert',
  workspace: 'Workspace',
  test: 'Test notification',
})
const notificationType = (item) =>
  Object.hasOwn(NOTIFICATION_TYPE_LABELS, item.kind) ? NOTIFICATION_TYPE_LABELS[item.kind] : ''
let fieldSequence = 0
const field = (title, control) => {
  const id = `portal-field-${++fieldSequence}`
  return `<div class="field"><label for="${id}">${esc(title)}</label>${control.replace(/^<(input|textarea|select)\b/, `<$1 id="${id}"`)}</div>`
}
const input = (name, title, type = 'text', value = '', extra = '') =>
  field(title, `<input name="${name}" type="${type}" value="${esc(value)}" ${extra}>`)
const area = (name, title, value = '', extra = '') =>
  field(title, `<textarea name="${name}" ${extra}>${esc(value)}</textarea>`)
const options = (items, selected = '', placeholder = 'Choose…') =>
  `<option value="">${esc(placeholder)}</option>${items.map((x) => `<option value="${esc(x.id)}" ${String(x.id) === String(selected) ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}`
const select = (name, title, items, selected = '', required = true) =>
  field(title, `<select name="${name}" ${required ? 'required' : ''}>${options(items, selected)}</select>`)
const btn = (text, action, id = '', cls = '') =>
  `<button type="button" class="${cls}" data-action="${action}" data-id="${esc(id)}">${text}</button>`
const iconBtn = (label, icon, action, id = '', cls = '') =>
  `<button type="button" class="${cls}" data-action="${action}" data-id="${esc(id)}" aria-label="${esc(label)}" title="${esc(label)}">${svgIcon(icon)}</button>`
const themeControl = () =>
  iconBtn(
    state.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
    state.theme === 'dark' ? 'sun' : 'moon',
    'theme-toggle',
    '',
    'theme-control',
  )
const authCardTop = () => `<div class="auth-card-top">${portalBrand()}${themeControl()}</div>`
const refreshControl = () => iconBtn('Refresh', 'refresh', 'refresh', '', 'refresh-control')
const applyPortalTheme = () => {
  document.documentElement.dataset.portalTheme = state.theme
  try {
    localStorage.setItem(PORTAL_THEME_KEY, state.theme)
  } catch {
    // Theme preference is a convenience; rendering must work when storage is blocked.
  }
}
const syncThemeControls = () => {
  applyPortalTheme()
  document.querySelectorAll('[data-action="theme-toggle"]').forEach((node) => {
    const replacement = document.createRange().createContextualFragment(themeControl()).firstElementChild
    node.replaceWith(replacement)
  })
}
applyPortalTheme()
const taskButton = (text, action, task, nextState, cls = '') =>
  btn(text, action, task.id, cls).replace(
    '<button ',
    `<button data-next-state="${esc(nextState)}" data-version="${task.version}" `,
  )
const empty = (text) => `<p class="empty">${esc(text)}</p>`
const fmtDateTime = (value) =>
  value
    ? new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(
        new Date(value),
      )
    : '—'
const jobFunctions = [
  'Scripting',
  'shooting/production',
  'video editing',
  'Canva design',
  'Instagram publishing',
  'website development',
  'website maintenance',
]
const analyticsQuickPresets = [
  ['24h', '24 hours'],
  ['3d', '3 days'],
  ['5d', '5 days'],
  ['7d', '7 days'],
  ['month', '1 month'],
]
const statusTag = (value) => `<span class="tag">${esc(value || 'Pending')}</span>`
const photoAvatar = (user, className, alt = '') => {
  const initials = user.name
    .split(/\s+/)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
  const photo = user.profile?.photoDataUrl
  return photo
    ? `<span class="${className}"><img src="${esc(photo)}" alt="${esc(alt)}"></span>`
    : `<span class="${className}" ${alt ? `role="img" aria-label="${esc(alt)}"` : 'aria-hidden="true"'}>${esc(initials)}</span>`
}
const clearPendingPhoto = () => {
  photoCropController?.abort()
  photoCropController = null
  state.photo = undefined
  state.photoFile = null
  state.photoCrop = { zoom: 1, x: 0.5, y: 0.5 }
  state.photoNotice = ''
  state.photoBusy = false
  state.photoToken++
}
function updateDailyTag(tag, status) {
  if (!tag) return
  const display = dailyStatusDisplay(status)
  if (tag.className !== `tag ${display.className}`) tag.className = `tag ${display.className}`
  if (tag.textContent !== display.label) tag.textContent = display.label
}
const section = (title, body, extra = '') =>
  `<section class="panel"><div class="panel-head"><h2>${title}</h2>${extra}</div>${body}</section>`

async function request(path, options = {}) {
  let response
  const csrfAtStart = state.csrf
  try {
    response = await fetch(API + path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrf } : {}),
        ...options.headers,
      },
    })
  } catch {
    throw new Error('Cannot reach the portal. Check your connection and try again.')
  }
  if (!response.ok) {
    let error
    try {
      await parseJsonResponse(response)
    } catch (caught) {
      error = caught
    }
    if (
      response.status === 401 &&
      csrfAtStart === state.csrf &&
      path !== '/login' &&
      path !== '/session' &&
      path !== '/register'
    ) {
      clearPendingPhoto()
      glimpses.close()
      state.user = null
      state.csrf = ''
      state.snapshot = null
      resetPlanning()
      state.push = null
      state.analytics = null
      state.analyticsSequence++
      state.error = 'Your session expired. Please sign in again.'
      login()
      error.sessionExpired = true
    }
    throw error
  }
  return response
}
const json = async (path, options) => parseJsonResponse(await request(path, options))
const post = (path, body) => json(path, { method: 'POST', body: JSON.stringify(body) })
async function load() {
  const user = state.user?.id,
    csrf = state.csrf
  const snapshot = await json('/snapshot')
  if (state.user?.id !== user || state.csrf !== csrf) return false
  announceInbox(snapshot.notifications)
  state.snapshot = snapshot
  state.user = snapshot.user
  state.serverOffset = serverOffset(snapshot.serverNow)
  return true
}
function flash(text, failure = false) {
  if (failure) glimpses.close()
  if (!state.user && document.querySelector('.auth') && state.error === 'Your session expired. Please sign in again.')
    return
  state.message = failure ? '' : text
  state.error = failure ? text : ''
  const node = document.querySelector('#modal:open #modal-feedback') || document.querySelector('#feedback')
  if (node) {
    node.textContent = text
    node.className = failure ? 'feedback error' : 'feedback success'
    node.focus()
  }
}
function scene() {
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
    gsap.from('.panel, .hero', {
      opacity: 0,
      y: 9,
      duration: 0.28,
      stagger: 0.035,
      ease: 'power1.out',
      clearProps: 'all',
    })
}

function login() {
  clearTimeout(inboxPopupTimer)
  inboxTracker.reset()
  state.notificationPopup = null
  glimpses.close()
  root.innerHTML = `<main class="auth"><div class="auth-card">${authCardTop()}<p class="eyebrow">Private workspace</p><h1>Welcome back.</h1><p class="muted">Sign in with your approved email address. Sessions expire at midnight IST, so sign in again each day.</p><div id="feedback" class="feedback ${state.error ? 'error' : ''}" role="alert" tabindex="-1">${esc(state.error)}</div><form data-form="login">${input('email', 'Email address', 'email', '', 'required autocomplete="username"')}${input('password', 'Portal password', 'password', '', 'required autocomplete="current-password"')}<button class="show-pass" type="button" data-action="show-password" aria-label="Show password" aria-pressed="false">Show password</button><button class="primary full" type="submit">Sign in</button></form><button class="text-button" type="button" data-action="register">Register / request access</button><p class="fine">New accounts require administrator approval before sign-in.</p></div></main>`
}
function register() {
  glimpses.close()
  state.error = ''
  root.innerHTML = `<main class="auth"><div class="auth-card">${authCardTop()}<p class="eyebrow">Request access</p><h1>Register for the workspace</h1><p class="muted">An administrator will review your request before you can sign in.</p><div id="feedback" class="feedback" role="alert" tabindex="-1"></div><form data-form="register">${input('name', 'Full name', 'text', '', 'required autocomplete="name"')}${input('designation', 'Designation', 'text', '', 'required')}${input('email', 'Email address', 'email', '', 'required autocomplete="email"')}${input('password', 'Password (at least 12 characters)', 'password', '', 'required minlength="12" autocomplete="new-password"')}${input('confirmation', 'Confirm password', 'password', '', 'required minlength="12" autocomplete="new-password"')}<button class="primary full" type="submit">Request access</button></form><button class="text-button" type="button" data-action="sign-in">Back to sign in</button></div></main>`
  root.querySelector('[name="name"]')?.focus()
}
function registrationConfirmation(message) {
  glimpses.close()
  root.innerHTML = `<main class="auth"><div class="auth-card">${authCardTop()}<p class="eyebrow">Request sent</p><h1 tabindex="-1">Wait for administrator approval</h1><p class="muted">${esc(message || 'Your registration request was received. You can sign in after an administrator approves it.')}</p><button class="text-button" type="button" data-action="sign-in">Back to sign in</button></div></main>`
  root.querySelector('h1')?.focus()
}
function changePassword() {
  glimpses.close()
  root.innerHTML = `<main class="auth"><div class="auth-card">${authCardTop()}<p class="eyebrow">Account security</p><h1>Set a new password</h1><p class="muted">Your temporary password must be changed before opening the workspace. Current password means the temporary password you used to sign in.</p><div id="feedback" class="feedback" role="alert" tabindex="-1"></div><form data-form="password">${input('currentPassword', 'Current password', 'password', '', 'required autocomplete="current-password"')}${input('newPassword', 'New password', 'password', '', 'required minlength="12" autocomplete="new-password"')}<button class="primary full" type="submit">Update password</button></form><button class="text-button" type="button" data-action="logout">Sign out</button></div></main>`
}
function navigation() {
  const unread = unreadCount(state.snapshot?.notifications)
  const nav = [
    ['dashboard', 'Overview'],
    ['tasks', 'My tasks'],
    ['team-tasks', 'Team tasks'],
    ['calendar', 'Calendar'],
    ['requests', 'Time off'],
    ['notifications', 'Inbox'],
    ['profile', 'Profile'],
    ...(admin()
      ? [
          ['team', 'Team'],
          ['clients', 'Clients'],
          ['admin-tasks', 'Assignments'],
          ['reviews', 'Review queue'],
          ['notes', 'Notes & broadcasts'],
          ['analytics', 'Analytics'],
        ]
      : []),
  ]
  return `<aside class="sidebar ${state.drawer ? 'open' : ''}" id="sidebar" aria-label="Workspace menu"><div class="side-brand">${portalBrand('sidebar')}<button class="side-close" type="button" data-action="drawer" aria-label="Close menu">${svgIcon('close')}</button></div><nav aria-label="Workspace">${nav.map(([key, title]) => `<a href="#${key}" class="${state.view === key ? 'active' : ''}" ${state.view === key ? 'aria-current="page"' : ''}>${title}${key === 'notifications' ? `<span class="inbox-count" ${unread ? '' : 'hidden'} aria-hidden="true">${unread}</span><span class="sr-only inbox-count-label">${unread ? `${unread} unread notification${unread === 1 ? '' : 's'}` : ''}</span>` : ''}</a>`).join('')}</nav><div class="side-foot"><span>${personName(state.user, state.user.name)}</span><small>${esc(state.user.role)}</small>${btn('Sign out', 'logout', '', 'quiet')}</div></aside>`
}
function syncInboxCount(notifications) {
  const link = document.querySelector('#sidebar nav a[href="#notifications"]')
  if (!link) return
  const count = unreadCount(notifications)
  const badge = link.querySelector('.inbox-count')
  badge.hidden = !count
  badge.textContent = String(count)
  link.querySelector('.inbox-count-label').textContent = count
    ? `${count} unread notification${count === 1 ? '' : 's'}`
    : ''
}
function announceInbox(notifications) {
  const arrivals = inboxTracker.observe(notifications)
  if (!arrivals.length) return
  state.notificationPopup = arrivals
  renderInboxPopup()
  clearTimeout(inboxPopupTimer)
  inboxPopupTimer = setTimeout(expireInboxPopup, 10_000)
}
function expireInboxPopup() {
  if (document.querySelector('#inbox-popup')?.contains(document.activeElement)) {
    inboxPopupTimer = setTimeout(expireInboxPopup, 10_000)
    return
  }
  state.notificationPopup = null
  renderInboxPopup()
}
function renderInboxPopup() {
  document.querySelector('#inbox-popup')?.remove()
  const items = state.notificationPopup
  if (!items?.length || !state.user || !document.querySelector('.layout')) return
  const newest = items.at(-1)
  const title =
    items.length > 1
      ? `${items.length} new inbox messages`
      : !['note', 'broadcast'].includes(newest.kind) && notificationType(newest)
        ? notificationType(newest)
        : newest.title
  root.insertAdjacentHTML(
    'beforeend',
    `<aside id="inbox-popup" class="inbox-popup" aria-label="New inbox message"><div role="status" aria-live="polite" aria-atomic="true"><strong>${esc(title)}</strong><p>${esc(items.length > 1 ? 'New notes or notifications are waiting in your inbox.' : senderIdentity(newest.sender) || 'New workspace notification')}</p></div><div class="actions">${btn('Open inbox', 'inbox-open', '', 'small primary')}${btn('Dismiss', 'inbox-dismiss', '', 'small')}</div></aside>`,
  )
}
function shell() {
  const previousNav = document.querySelector('#sidebar nav')
  if (previousNav) state.navScrollTop = previousNav.scrollTop
  let content
  const views = {
    dashboard,
    tasks: () => tasks(false),
    'team-tasks': () => tasks(true),
    calendar,
    requests,
    notifications,
    profile,
    team,
    clients,
    'admin-tasks': adminTasks,
    reviews,
    notes,
    analytics: analyticsView,
  }
  content = (views[state.view] || dashboard)()
  root.innerHTML = `<a class="skip-link" href="#main">Skip to content</a><div class="layout">${navigation()}<div class="scrim ${state.drawer ? 'visible' : ''}" data-action="drawer"></div><div class="work"><header class="topbar"><button type="button" class="menu" data-action="drawer" aria-controls="sidebar" aria-label="Open menu" aria-expanded="${state.drawer}">${svgIcon('menu')}</button><div class="topbar-context"><span class="eyebrow">Adplix Media / ${esc(state.view.replaceAll('-', ' '))}</span><p>${esc(state.snapshot?.today || '')}</p></div>${themeControl()}${refreshControl()}<div class="identity">${photoAvatar(state.user, 'identity-avatar')}<div class="identity-copy"><strong>${personName(state.user, state.user.name)}</strong><div class="identity-meta"><span>${esc(state.user.role)}</span><span>${esc(state.user.designation || 'Unassigned')}</span></div></div></div></header><main id="main" class="content" tabindex="-1"><div id="feedback" class="feedback ${state.error ? 'error' : state.message ? 'success' : ''}" role="alert" tabindex="-1">${esc(state.error || state.message)}</div>${content}</main></div></div><dialog id="modal" aria-labelledby="modal-title"><div id="modal-body"></div><button class="dialog-close" type="button" data-action="close-modal" aria-label="Close dialog">${svgIcon('close')}</button></dialog>`
  glimpses.sync()
  renderInboxPopup()
  syncDailyStatuses(state.snapshot)
  const sidebar = document.querySelector('#sidebar')
  sidebar.querySelector('nav').scrollTop = state.navScrollTop
  document.querySelectorAll('label.field > select').forEach((control) => {
    control.setAttribute('aria-label', control.parentElement.querySelector('span').textContent)
  })
  document.querySelectorAll('.table-wrap').forEach((region) => {
    region.tabIndex = 0
    region.setAttribute('role', 'region')
    region.setAttribute('aria-label', region.querySelector('caption')?.textContent || 'Report data')
  })
  if (matchMedia('(max-width: 900px)').matches) {
    sidebar.inert = !state.drawer
    if (state.drawer) document.querySelector('.work').inert = true
  }
  syncTodayAttendance()
  scene()
}
function taskCard(task, readonly = false) {
  const person = arr(state.snapshot.employees).find((e) => e.id === task.assigneeId)
  const client = arr(state.snapshot.clients).find((c) => c.id === task.clientId)
  const overdue = task.overdue && ['Assigned', 'In-progress'].includes(task.state)
  const mine = task.assigneeId === state.user.id
  let actions = ''
  if (!readonly && mine && (!admin() || task.assigneeId === state.user.id)) {
    const next = { Assigned: 'In-progress', 'In-progress': 'Completed', Completed: 'In-progress' }[task.state]
    if (next)
      actions = taskButton(
        { Assigned: 'Start task', 'In-progress': 'Complete task', Completed: 'Reopen task' }[task.state],
        'transition',
        task,
        next,
        'small',
      )
  }
  if (admin() && !readonly && task.state === 'Completed')
    actions = `${taskButton('Approve', 'approve', task, 'Approved', 'small primary')}${btn('Reject', 'reject', task.id, 'small')}${mine ? taskButton('Reopen', 'transition', task, 'In-progress', 'small') : ''}`
  const rating = task.rating
    ? `<div class="task-rating" aria-label="Rating ${esc(task.rating)} out of 5">★ ${esc(task.rating)}/5${task.ratingNote ? ` · ${esc(task.ratingNote)}` : ''}</div>`
    : ''
  const tone = taskStateClass(task)
  return `<article class="task-card ${tone} ${overdue ? 'overdue' : ''}" data-task-id="${esc(task.id)}" data-readonly="${readonly}"><div class="task-top"><span class="eyebrow">${esc(task.jobFunction || 'Task')} · ${esc(client?.name || 'No client')}</span><span class="tag ${tone}">${esc(task.state || 'Pending')}</span></div><h3>${esc(task.title)}</h3>${task.description ? `<p>${esc(task.description)}</p>` : ''}<div class="task-meta"><span><strong class="overdue-label" ${overdue ? '' : 'hidden'}>Overdue · </strong>Due ${fmtDateTime(task.deadline)}</span><span class="task-duration">Working time ${duration(task.workSeconds)}</span>${readonly || admin() || mine ? `<span>${personName(person, 'Former employee')}</span>` : ''}</div>${rating}${actions ? `<div class="actions">${actions}</div>` : ''}</article>`
}
function dashboard() {
  const s = state.snapshot,
    own = sortTasks(arr(s.tasks).filter((t) => t.assigneeId === state.user.id)),
    active = own.filter((t) => t.state !== 'Approved')
  const all = sortTasks(arr(s.tasks)),
    review = all.filter((t) => t.state === 'Completed'),
    completedWork = all.filter((t) => ['Completed', 'Approved'].includes(t.state)),
    overdue = all.filter((t) => t.overdue)
  const update = s.updateStatus || {},
    today = arr(s.updates).find((u) => u.employeeId === state.user.id && u.date === s.today)
  return `<div class="hero"><div><p class="eyebrow">${admin() ? 'Team operations' : 'Your workspace'}</p><h1>${admin() ? 'Keep work moving.' : 'Today’s work, in focus.'}</h1><p class="muted">${admin() ? 'Assignments, approvals and updates in one place.' : 'Your tasks and daily check-in, without the noise.'}</p></div></div><div class="metrics">${(admin()
    ? [
        ['Active tasks', all.filter((t) => ['Assigned', 'In-progress'].includes(t.state)).length],
        ['Completed work', completedWork.length],
        ['Awaiting review', review.length],
        ['Overdue', overdue.length],
      ]
    : [
        ['Open tasks', active.length],
        ['Completed work', own.filter((t) => ['Completed', 'Approved'].includes(t.state)).length],
        ['Overdue', active.filter((t) => t.overdue).length],
        ['Working today', s.today || '—'],
      ]
  )
    .map(([k, v]) => `<div class="metric"><span>${k}</span><strong>${esc(v)}</strong></div>`)
    .join('')}</div><div class="grid"><div>${section(
    admin() ? 'Review queue' : 'My current tasks',
    (admin() ? review : active)
      .slice(0, 6)
      .map((t) => taskCard(t))
      .join('') || empty('Nothing needs attention right now.'),
    `<a class="inline-link" href="#${admin() ? 'reviews' : 'tasks'}">View all →</a>`,
  )}</div><div>${
    !admin()
      ? section(
          'Daily update',
          `<p class="muted" id="daily-status">${statusTag(update.status)} ${update.deadline ? `Due ${fmtDateTime(update.deadline)}` : ''}</p><p class="fine">Daily updates stay open until the 19:00 IST business-day close.</p><form data-form="update">${area('text', 'What are you working on today?', today?.text || '', 'required maxlength="2000" rows="4"')}<button class="primary" type="submit">${today ? 'Save update' : 'Submit update'}</button></form>`,
        )
      : section(
          'Team updates today',
          arr(s.employees)
            .filter((e) => e.active && e.role === 'Employee')
            .map((e) => {
              const u = arr(s.updates).find((x) => x.date === s.today && x.employeeId === e.id)
              return `<div class="list-item" data-update-employee="${esc(e.id)}"><div class="split"><strong>${personName(e, e.name)}</strong>${statusTag(e.updateStatus?.status || (u ? 'Submitted' : 'Pending'))}</div><p class="update-text">${u ? esc(u.text) : 'No update submitted yet.'}</p></div>`
            })
            .join('') || empty('No active employees.'),
        )
  }${section('Notes', `<div id="notes-items">${noteItems(s.notes, false)}</div>`)}</div></div>`
}
function targetProgress(selectedMonth) {
  const month = selectedMonth || state.snapshot.today.slice(0, 7),
    targets = arr(state.snapshot.targets).filter((t) => t.month === month)
  if (!targets.length) return empty(`No monthly client targets recorded for ${month}.`)
  return targets
    .map((target) => {
      const client = arr(state.snapshot.clients).find((c) => c.id === target.clientId)
      return `<div class="list-item"><div class="split"><strong>${esc(client?.name || 'Client')}</strong><span class="tag">${esc(serviceTypeLabel(target.contentType || client?.serviceType))}</span></div><p>${esc(target.postedCount)} of ${esc(target.requiredCount)} posted</p></div>`
    })
    .join('')
}

function teamTaskDateRange(todayStr, filter) {
  const unit = filter?.unit || 'month'
  const offset = filter?.offset || 0
  const baseStr = todayStr && /^\d{4}-\d{2}-\d{2}$/.test(todayStr) ? todayStr : new Date().toISOString().slice(0, 10)

  if (unit === 'all') {
    return {
      unit: 'all',
      offset: 0,
      from: null,
      to: null,
      label: 'All tasks (all time)',
      monthKey: baseStr.slice(0, 7),
      isCurrent: true,
    }
  }

  if (unit === 'month') {
    const [y, m] = baseStr.slice(0, 7).split('-').map(Number)
    const target = new Date(Date.UTC(y, m - 1 + offset, 1))
    const targetY = target.getUTCFullYear()
    const targetM = target.getUTCMonth() + 1
    const monthKey = `${targetY}-${String(targetM).padStart(2, '0')}`
    const from = `${monthKey}-01`
    const lastDay = new Date(Date.UTC(targetY, targetM, 0)).getUTCDate()
    const to = `${monthKey}-${String(lastDay).padStart(2, '0')}`
    const monthNames = [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ]
    const label = `${monthNames[targetM - 1]} ${targetY}`
    return {
      unit: 'month',
      offset,
      from,
      to,
      label,
      monthKey,
      isCurrent: offset === 0,
    }
  }

  if (unit === 'week') {
    const baseDate = new Date(`${baseStr}T00:00:00Z`)
    const dayOfWeek = (baseDate.getUTCDay() + 6) % 7 // Monday = 0, Sunday = 6
    const mondayMs = baseDate.getTime() - dayOfWeek * 86_400_000 + offset * 7 * 86_400_000
    const sundayMs = mondayMs + 6 * 86_400_000
    const fromDate = new Date(mondayMs)
    const toDate = new Date(sundayMs)
    const from = fromDate.toISOString().slice(0, 10)
    const to = toDate.toISOString().slice(0, 10)
    const shortMonth = (d) =>
      ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]
    const label = `${shortMonth(fromDate)} ${fromDate.getUTCDate()} – ${shortMonth(toDate)} ${toDate.getUTCDate()}, ${toDate.getUTCFullYear()}`
    return {
      unit: 'week',
      offset,
      from,
      to,
      label,
      monthKey: from.slice(0, 7),
      isCurrent: offset === 0,
    }
  }

  if (unit === 'day') {
    const baseDate = new Date(`${baseStr}T00:00:00Z`)
    const targetMs = baseDate.getTime() + offset * 86_400_000
    const target = new Date(targetMs)
    const dateStr = target.toISOString().slice(0, 10)
    const shortMonth = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][
      target.getUTCMonth()
    ]
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][target.getUTCDay()]
    const label =
      offset === 0
        ? `Today · ${weekday}, ${shortMonth} ${target.getUTCDate()}, ${target.getUTCFullYear()}`
        : `${weekday}, ${shortMonth} ${target.getUTCDate()}, ${target.getUTCFullYear()}`
    return {
      unit: 'day',
      offset,
      from: dateStr,
      to: dateStr,
      label,
      monthKey: dateStr.slice(0, 7),
      isCurrent: offset === 0,
    }
  }
}

function filterTasksByPeriod(taskList, range) {
  if (!range || range.unit === 'all' || !range.from || !range.to) return taskList
  const { from, to, isCurrent } = range
  return taskList.filter((task) => {
    const created = task.createdAt ? task.createdAt.slice(0, 10) : ''
    const deadline = task.deadline ? task.deadline.slice(0, 10) : created
    const completed = task.completedAt ? task.completedAt.slice(0, 10) : ''
    if (deadline && deadline >= from && deadline <= to) return true
    if (created && created >= from && created <= to) return true
    if (completed && completed >= from && completed <= to) return true
    if (isCurrent && ['Assigned', 'In-progress'].includes(task.state) && (!created || created <= to)) return true
    return false
  })
}

function teamTasksFilterBar(range, totalCount) {
  const { unit, label, isCurrent } = range
  const currentLabel = unit === 'day' ? 'Today' : unit === 'week' ? 'This week' : 'Current month'
  return `<div class="team-filter-bar" role="region" aria-label="Team tasks period filter">
    <div class="team-filter-scale" role="group" aria-label="Filter time range">
      <button type="button" class="team-scale-btn ${unit === 'day' ? 'is-active' : ''}" data-action="team-filter-unit" data-unit="day" aria-pressed="${unit === 'day'}">Days</button>
      <button type="button" class="team-scale-btn ${unit === 'week' ? 'is-active' : ''}" data-action="team-filter-unit" data-unit="week" aria-pressed="${unit === 'week'}">Weeks</button>
      <button type="button" class="team-scale-btn ${unit === 'month' ? 'is-active' : ''}" data-action="team-filter-unit" data-unit="month" aria-pressed="${unit === 'month'}">Months</button>
      <button type="button" class="team-scale-btn ${unit === 'all' ? 'is-active' : ''}" data-action="team-filter-unit" data-unit="all" aria-pressed="${unit === 'all'}">All</button>
    </div>
    ${
      unit !== 'all'
        ? `
      <div class="team-filter-nav" role="group" aria-label="Navigate ${unit}s">
        <button type="button" class="team-nav-btn" data-action="team-filter-prev" aria-label="Previous ${unit}">‹ Prev</button>
        <button type="button" class="team-nav-btn ${isCurrent ? 'is-current' : ''}" data-action="team-filter-current">${currentLabel}</button>
        <button type="button" class="team-nav-btn" data-action="team-filter-next" aria-label="Next ${unit}">Next ›</button>
      </div>
    `
        : ''
    }
    <div class="team-filter-meta">
      <span class="team-filter-period"><strong>${esc(label)}</strong></span>
      <span class="team-filter-count tag">${totalCount} task${totalCount === 1 ? '' : 's'}</span>
    </div>
  </div>`
}

function tasks(teamView) {
  state.teamFilter = state.teamFilter || { unit: 'month', offset: 0 }
  const allViewTasks = tasksForView(arr(state.snapshot.tasks), state.user, teamView)
  const range = teamView ? teamTaskDateRange(state.snapshot.today, state.teamFilter) : null
  const filtered = teamView ? filterTasksByPeriod(allViewTasks, range) : allViewTasks
  const list = sortTasks(filtered)
  const guidance = teamView
    ? admin()
      ? 'All assignments are visible here, including your own.'
      : 'Colleagues’ assignments are read-only.'
    : 'Working duration follows business hours and excludes approved absences.'
  const filterHtml = teamView ? teamTasksFilterBar(range, list.length) : ''
  return `<div class="page-heading"><div><p class="eyebrow">${teamView ? 'Shared visibility' : 'Assignments'}</p><h1>${teamView ? 'Team tasks' : 'My tasks'}</h1><p class="muted">${guidance}</p></div></div>${filterHtml}${teamView ? section('Monthly client targets', targetProgress(range.monthKey)) : ''}<div class="task-list">${list.map((t) => taskCard(t, teamView)).join('') || empty('No tasks to show for this period.')}</div>`
}
function requests() {
  const s = state.snapshot
  const requestGuidance = admin()
    ? '<p class="muted">Another active Admin must review your request. Your reason and any decision note stay inside the portal.</p>'
    : ''
  return `<div class="page-heading"><div><p class="eyebrow">Availability</p><h1>Time off & permissions</h1></div></div><div class="grid"><div>${section(
    'Requests',
    sortNewest(arr(s.absences))
      .map(
        (a) =>
          `<div class="list-item"><div class="split"><strong>${esc(a.kind === 'leave' ? 'Leave' : 'Hourly permission')} · ${personName(
            arr(s.employees).find((e) => e.id === a.employeeId),
            'You',
          )}</strong>${statusTag(a.status)}</div><p>${esc(a.kind === 'leave' ? `${a.start} — ${a.end}` : `${fmtDateTime(a.start)} — ${fmtDateTime(a.end)}`)}</p><p>${esc(a.reason)}</p>${a.decisionNote ? `<p class="muted">Decision: ${esc(a.decisionNote)}</p>` : ''}${admin() && a.status === 'Pending' && a.employeeId !== state.user.id ? `<div class="actions">${btn('Approve', 'absence-approve', a.id, 'small primary')}${btn('Reject', 'absence-reject', a.id, 'small')}</div>` : ''}${admin() && a.status === 'Pending' && a.employeeId === state.user.id ? '<p class="fine">Another active Admin must review this request.</p>' : ''}</div>`,
      )
      .join('') || empty('No requests yet.'),
  )}</div><div>${section('Request leave', `${requestGuidance}<form data-form="absence-leave">${input('start', 'First day', 'date', '', 'required')}${input('end', 'Last day', 'date', '', 'required')}${area('reason', 'Reason', '', 'required rows="3"')}<button class="primary" type="submit">Send leave request</button></form>`) + section('Request hourly permission', `${requestGuidance}<form data-form="absence-permission">${input('date', 'Date', 'date', '', 'required')}${input('startTime', 'From', 'time', '', 'required')}${input('endTime', 'To', 'time', '', 'required')}${area('reason', 'Reason', '', 'required rows="3"')}<button class="primary" type="submit">Send permission request</button></form>`) + (admin() ? section('Decisions', '<p class="muted">Approvals update eligible task working time. Deadlines change only when adjusted explicitly.</p>') : '')}</div></div>`
}
function notifications() {
  const list = sortNewest(state.snapshot.notifications)
  const clearAllHeader = list.length
    ? `<div class="inbox-toolbar">${btn('Clear all messages', 'notification-clear-all', '', 'small quiet')}</div>`
    : ''
  return `<div class="page-heading"><div><p class="eyebrow">Messages</p><h1>Inbox</h1></div></div>${section('Notifications', `${clearAllHeader}<div id="inbox-items" aria-live="polite">${list.map(notificationItem).join('') || empty('Your inbox is clear.')}</div>`)}${section('Device notifications', `<p class="muted">The inbox remains available if device notifications are denied or unavailable. Alerts can arrive when the portal is closed on supported devices, subject to browser and device settings.</p><p class="fine">${esc(devicePushGuidance({ navigator, window }).message)}</p><p id="push-status" role="status">${esc(state.push?.message || 'Checking browser support…')}</p><div id="push-controls" class="actions">${pushControls()}</div><p id="push-test-result" role="status" aria-live="polite"></p>`)}`
}
function pushControls() {
  const push = state.push
  if (!push?.key || !push.available) return ''
  return `${push.enabled ? btn('Disable notifications', 'push-disable') + btn('Send test notification', 'push-test') : btn('Enable notifications', 'push-enable', '', 'primary')}`
}
function syncPushUI() {
  const status = document.querySelector('#push-status')
  if (status) status.textContent = state.push?.message || 'Checking browser support…'
  const controls = document.querySelector('#push-controls')
  if (controls) controls.innerHTML = pushControls()
}
function notificationItem(n) {
  const type = notificationType(n)
  return `<div class="list-item ${n.readAt ? '' : 'unread'}" data-notification-id="${esc(n.id)}" data-read-at="${esc(n.readAt || '')}"><div class="split"><strong>${esc(n.title)}</strong><small>${fmtDateTime(n.createdAt)}</small></div>${type ? `<small class="tag">${type}</small>` : ''}${inboxSender(n.sender) ? `<small class="sender-identity">${inboxSender(n.sender)}</small>` : ''}<p>${esc(n.text)}</p><div class="actions">${!n.readAt ? btn('Mark as read', 'notification-read', n.id, 'small') : ''}${btn('Clear', 'notification-clear', n.id, 'small quiet')}</div></div>`
}
function syncInbox(notifications) {
  syncInboxCount(notifications)
  if (state.view !== 'notifications') return
  const container = document.querySelector('#inbox-items')
  if (!container) return
  const list = sortNewest(notifications)
  const existing = new Map(
    [...container.querySelectorAll('[data-notification-id]')].map((node) => [node.dataset.notificationId, node]),
  )
  const keep = new Set(list.map((item) => String(item.id)))
  for (const [id, node] of existing) if (!keep.has(id)) node.remove()
  const emptyNode = container.querySelector('.empty')
  if (list.length) emptyNode?.remove()
  for (let index = list.length - 1; index >= 0; index--) {
    const item = list[index]
    const id = String(item.id)
    let node = existing.get(id)
    if (
      !node ||
      ((node.dataset.readAt !== (item.readAt || '') ||
        node.querySelector('.sender-identity')?.innerHTML !== inboxSender(item.sender)) &&
        !node.contains(document.activeElement))
    ) {
      const template = document.createElement('template')
      template.innerHTML = notificationItem(item)
      const updated = template.content.firstElementChild
      if (node) node.replaceWith(updated)
      node = updated
    }
    const next = index + 1 < list.length ? existing.get(String(list[index + 1].id)) : null
    if (node.parentElement !== container || node.nextSibling !== next) container.insertBefore(node, next)
    existing.set(id, node)
  }
  if (!list.length && !emptyNode) container.insertAdjacentHTML('beforeend', empty('Your inbox is clear.'))
}
function calendar() {
  return `<div class="page-heading"><div><p class="eyebrow">Planning</p><h1>Calendar</h1><p class="muted">Task deadlines and shared events, together. All dates and times use IST.</p></div>${admin() ? btn('Add event', 'event-new', '', 'primary') : ''}</div><div id="calendar-planning">${calendarContent()}</div>`
}
function calendarContent() {
  const month = state.calendarMonth || state.snapshot.today.slice(0, 7)
  const selectedDate =
    state.calendarDate || (month === state.snapshot.today.slice(0, 7) ? state.snapshot.today : `${month}-01`)
  return renderCalendar({
    snapshot: state.snapshot,
    user: state.user,
    month,
    selectedDate,
    filters: state.calendarFilters,
    summaryView: state.calendarSummary,
  })
}
function assignmentContent() {
  const groups = groupTasksByMonth(arr(state.snapshot.tasks), state.snapshot.today, sortTasks)
  if (state.assignmentMonth !== 'all' && !groups.some((group) => group.month === state.assignmentMonth))
    state.assignmentMonth = 'all'
  const choices = groups
    .map(
      (group) =>
        `<option value="${esc(group.month)}" ${state.assignmentMonth === group.month ? 'selected' : ''}>${esc(group.label)} (${group.tasks.length})</option>`,
    )
    .join('')
  return `<div class="assignment-toolbar"><label class="field"><span>Deadline month · IST</span><select data-assignment-filter aria-label="Deadline month · IST"><option value="all" ${state.assignmentMonth === 'all' ? 'selected' : ''}>All months</option>${choices}</select></label><p class="fine">Overdue → In-progress → Assigned → Completed<span>Approved tasks appear last. Current month first, then newest months.</span></p></div><div id="assignment-groups">${renderAssignmentGroups(state.snapshot, state.assignmentMonth, taskCard, btn)}</div>`
}
function resetPlanning() {
  state.calendarMonth = null
  state.calendarDate = null
  state.calendarFilters = {}
  state.calendarSummary = ''
  state.assignmentMonth = 'all'
}
function redrawPlanning(region, html, focusTarget) {
  if (!region) return
  const focused = region.contains(document.activeElement) ? document.activeElement : null
  const focus =
    focusTarget ||
    (focused
      ? {
          action: focused.dataset.action,
          id: focused.dataset.id,
          calendarFilter: focused.dataset.calendarFilter,
          assignmentFilter: focused.hasAttribute('data-assignment-filter'),
        }
      : null)
  region.innerHTML = html
  if (focus) {
    const target = [...region.querySelectorAll('button,select')].find((node) =>
      focus.calendarFilter
        ? node.dataset.calendarFilter === focus.calendarFilter
        : focus.assignmentFilter
          ? node.hasAttribute('data-assignment-filter')
          : node.dataset.action === focus.action && node.dataset.id === focus.id,
    )
    target?.focus({ preventScroll: true })
  }
}
function syncPlanning(previousSnapshot, snapshot) {
  if (planningSignature(previousSnapshot) === planningSignature(snapshot)) return
  if (state.view === 'calendar') redrawPlanning(document.querySelector('#calendar-planning'), calendarContent())
  if (state.view === 'admin-tasks') redrawPlanning(document.querySelector('#assignment-planning'), assignmentContent())
}
function eventForm(event) {
  return `<form data-form="event" data-id="${esc(event?.id || '')}"><div class="form-grid">${input('title', 'Event title', 'text', event?.title || '', 'required maxlength="200"')}${input('date', 'Date', 'date', event?.date || state.calendarDate || state.snapshot.today, 'required')}${input('time', 'Time (optional) · IST', 'time', event?.time || '')}</div>${area('description', 'Details', event?.description || '', 'maxlength="1000" rows="3"')}<button class="primary" type="submit">${event ? 'Save event' : 'Add event'}</button></form>`
}
function profile() {
  const p = state.user.profile || {}
  const displayed = state.photo === undefined ? p.photoDataUrl : state.photo
  const hasCropSource = Boolean(state.photoFile || p.photoDataUrl)
  const preview = photoAvatar(
    { ...state.user, profile: { ...p, photoDataUrl: displayed } },
    'profile-photo-preview',
    `Profile photo of ${state.user.name}`,
  )
  const controls = `<div class="profile-photo">${preview}<div class="photo-controls">
    <label for="profile-photo-input">Choose a profile photo</label>
    <input id="profile-photo-input" type="file" accept="image/png,image/jpeg,image/webp" ${state.photoBusy ? 'disabled' : ''} aria-describedby="profile-photo-hint">
     <p class="fine" id="profile-photo-hint">PNG, JPEG or WebP, up to 5 MiB. Drag to position and zoom in the crop dialog, then save your 512 × 512 px photo.</p>
     ${btn('Edit photo', 'photo-edit', '', 'small').replace('<button ', `<button ${!hasCropSource || state.photoBusy ? 'disabled' : ''} `)}
    <p class="fine" id="profile-photo-status" role="status" aria-live="polite">${esc(photoStatus())}</p>
    <div class="actions">${btn('Save photo', 'photo-save', '', 'small primary').replace('<button ', `<button ${state.photo === undefined || state.photoBusy ? 'disabled' : ''} `)}${btn('Remove photo', 'photo-remove', '', 'small').replace('<button ', `<button ${!displayed || state.photoBusy ? 'disabled' : ''} `)}${btn('Cancel changes', 'photo-cancel', '', 'small').replace('<button ', `<button ${state.photo === undefined || state.photoBusy ? 'disabled' : ''} `)}</div>
  </div></div>`
  return `<div class="page-heading"><div><p class="eyebrow">Account</p><h1>My profile</h1><p class="muted">${personName(state.user, state.user.name)} · ${esc(state.user.employeeId)} · ${esc(state.user.email)}</p></div></div><div class="grid"><div>${section('Photo', controls)}${section('Details', `<form data-form="profile">${input('designation', 'Designation', 'text', state.user.designation || '', 'required')}${input('phone', 'Phone (optional)', 'tel', p.phone || '')}${area('bio', 'About (optional)', p.bio || '', 'rows="4"')}<button class="primary" type="submit">Save profile</button></form>`)}</div><div>${section('Password', `<form data-form="password">${input('currentPassword', 'Current password', 'password', '', 'required autocomplete="current-password"')}${input('newPassword', 'New password', 'password', '', 'required minlength="12" autocomplete="new-password"')}<button type="submit">Change password</button></form>`)}</div></div>`
}
function photoStatus() {
  if (state.photoNotice) return state.photoNotice
  if (state.photo !== undefined) return `Preview: ${PROFILE_PHOTO_SIZE} × ${PROFILE_PHOTO_SIZE} px. Not saved yet.`
  return state.user?.profile?.photoDataUrl ? 'Saved photo. Edit photo to prepare a new crop.' : 'No photo selected yet.'
}
function syncPhotoControls() {
  const controls = document.querySelector('.photo-controls')
  if (!controls || state.view !== 'profile') return
  const busy = state.photoBusy || state.busy
  controls.setAttribute('aria-busy', String(busy))
  controls.querySelectorAll('input').forEach((control) => {
    control.disabled = busy
  })
  controls.querySelector('[data-action="photo-edit"]').disabled =
    busy || !(state.photoFile || state.user.profile?.photoDataUrl)
  controls.querySelector('[data-action="photo-save"]').disabled = busy || state.photo === undefined
  controls.querySelector('[data-action="photo-cancel"]').disabled = busy || state.photo === undefined
  controls.querySelector('[data-action="photo-remove"]').disabled =
    busy || !(state.photo === undefined ? state.user.profile?.photoDataUrl : state.photo)
  controls.querySelector('#profile-photo-status').textContent = photoStatus()
  const preview = document.querySelector('.profile-photo-preview')
  const photo = state.photo === undefined ? state.user.profile?.photoDataUrl : state.photo
  if (preview)
    preview.outerHTML = photoAvatar(
      { ...state.user, profile: { ...state.user.profile, photoDataUrl: photo } },
      'profile-photo-preview',
      `Profile photo of ${state.user.name}`,
    )
}
function photoSource() {
  return state.photoFile || (state.user.profile?.photoDataUrl ? savedPhotoFile(state.user.profile.photoDataUrl) : null)
}
async function stagePhoto(file, crop = { zoom: 1, x: 0.5, y: 0.5 }) {
  if (state.view !== 'profile' || state.photoBusy || state.busy) return
  const token = ++state.photoToken,
    user = state.user.id,
    csrf = state.csrf
  const controller = new AbortController()
  photoCropController = controller
  const focusTarget = document.activeElement
  const previousNotice = state.photoNotice
  const isCurrent = () =>
    !controller.signal.aborted &&
    state.photoToken === token &&
    state.user?.id === user &&
    state.csrf === csrf &&
    state.view === 'profile'
  state.photoBusy = true
  state.photoNotice = 'Position your photo in the crop dialog.'
  syncPhotoControls()
  try {
    const selected = await cropPhoto(file, { crop, restoreFocus: null, signal: controller.signal })
    if (!isCurrent()) return
    if (!selected) {
      state.photoNotice = previousNotice
      return
    }
    state.photoNotice = 'Preparing photo…'
    syncPhotoControls()
    const photo = await preparePhoto(file, PROFILE_PHOTO_SIZE, selected)
    if (!isCurrent()) return
    state.photo = photo
    // Retain the upload while staged, so editing it again does not compound JPEG loss.
    state.photoFile = file
    state.photoCrop = { ...selected }
    state.photoNotice = `Preview: ${PROFILE_PHOTO_SIZE} × ${PROFILE_PHOTO_SIZE} px. Not saved yet.`
  } catch (error) {
    if (isCurrent()) state.photoNotice = error.message
  } finally {
    if (isCurrent()) {
      photoCropController = null
      state.photoBusy = false
      const input = document.querySelector('#profile-photo-input')
      if (input) input.value = ''
      syncPhotoControls()
      if (focusTarget?.isConnected && document.activeElement === document.body)
        focusTarget.focus({ preventScroll: true })
    }
  }
}
function employeeForm(person) {
  const editing = Boolean(person)
  return `<form data-form="employee" data-id="${esc(person?.id || '')}"><div class="form-grid">${input('name', 'Name', 'text', person?.name, 'required')}${input('designation', 'Designation', 'text', person?.designation || 'Employee', 'required')}${input('employeeId', 'Employee ID', 'text', person?.employeeId, 'required')}${input('email', 'Allowed personal email', 'email', person?.email, 'required autocomplete="off"')}${!editing ? input('password', 'Temporary portal password', 'password', '', 'required minlength="12" autocomplete="new-password"') : ''}</div><fieldset><legend>Job functions</legend><div class="check-grid">${jobFunctions.map((j) => `<label class="check"><input type="checkbox" name="jobFunctions" value="${esc(j)}" ${arr(person?.jobFunctions).includes(j) ? 'checked' : ''}><span>${esc(j)}</span></label>`).join('')}</div></fieldset><button class="primary" type="submit">${editing ? 'Save employee' : 'Add employee'}</button></form>`
}
function adminForm() {
  return `<form data-form="admin"><div class="form-grid">${input('name', 'Name', 'text', '', 'required autocomplete="name"')}${input('designation', 'Designation', 'text', 'Admin', 'required')}${input('employeeId', 'Employee ID', 'text', '', 'required autocomplete="off"')}${input('email', 'Email address', 'email', '', 'required autocomplete="email"')}${input('password', 'Temporary portal password', 'password', '', 'required minlength="12" autocomplete="new-password"')}</div><p class="fine admin-account-note">The temporary password is used only for first sign-in and is never shown in the account list.</p><button class="primary" type="submit">Add admin</button></form>`
}
function adminAccounts() {
  if (!admin()) return ''
  const accounts = arr(state.snapshot.employees).filter((e) => e.role === 'Admin')
  return section(
    'Admin accounts',
    `<p class="muted admin-account-note">Manage administrator access separately from employee job functions. The server prevents deactivating the final active Admin.</p>${adminForm()}<div class="admin-account-list">${accounts.map((account) => `<div class="list-item"><div class="split"><div><strong>${personName(account, account.name)}</strong><p>${esc(account.designation || 'Admin')} · ${esc(account.employeeId)} · ${esc(account.email || 'Email private')}</p></div>${statusTag(account.active ? 'Active' : 'Inactive')}</div><div class="actions">${account.id === state.user.id ? '<a href="#profile">Change password</a>' : btn('Reset password', 'admin-reset', account.id, 'small')}${account.active ? `${btn('Edit designation', 'designation-edit', account.id, 'small')}${btn('Deactivate', 'admin-deactivate', account.id, 'small danger')}` : btn('Reactivate', 'admin-reactivate', account.id, 'small')}</div></div>`).join('') || empty('No admin accounts yet.')}</div>`,
  )
}
function team() {
  if (!admin()) return ''
  const registrations = sortNewest(state.snapshot.registrations)
  return `<div class="page-heading"><div><p class="eyebrow">People</p><h1>Team</h1></div></div>${section('Registration requests', registrations.map((r) => `<div class="list-item"><div class="split"><div><strong>${esc(r.name)}</strong><p>${esc(r.designation || 'Employee')} · ${esc(r.email)}</p><small>Requested ${fmtDateTime(r.createdAt)}${r.decidedAt ? ` · Reviewed ${fmtDateTime(r.decidedAt)}` : ''}</small></div>${statusTag(r.status)}</div>${r.status === 'Pending' ? `<div class="actions">${btn('Approve', 'registration-approve', r.id, 'small primary')}${btn('Reject', 'registration-reject', r.id, 'small')}</div>` : ''}</div>`).join('') || empty('No registration requests yet.'))}${section('Add employee', employeeForm())}${section(
    'Employees',
    sortNewest(state.snapshot.employees)
      .filter((e) => e.role !== 'Admin')
      .map(
        (e) =>
          `<div class="list-item"><div class="split"><div><strong>${personName(e, e.name)}</strong><p>${esc(e.designation || 'Employee')} · ${esc(e.employeeId)} · ${esc(e.email || 'Email private')}</p><small>${esc(arr(e.jobFunctions).join(' · ') || 'No job functions')}</small></div>${statusTag(e.active ? 'Active' : 'Inactive')}</div><div class="actions">${e.active ? `${btn('Edit', 'employee-edit', e.id, 'small')}${btn('Reset password', 'employee-reset', e.id, 'small')}${btn('Deactivate', 'employee-deactivate', e.id, 'small danger')}` : `${btn('Reset password', 'employee-reset', e.id, 'small')}${btn('Reactivate', 'employee-reactivate', e.id, 'small')}`}</div></div>`,
      )
      .join('') || empty('No employees yet.'),
  )}${adminAccounts()}`
}
function clientForm(client) {
  return `<form data-form="client" data-id="${esc(client?.id || '')}"><div class="form-grid">${input('name', 'Client name', 'text', client?.name, 'required')}${input('service', 'Service provided', 'text', client?.service, 'required')}<label class="field"><span>Service type</span><select name="serviceType" required><option value="videos" ${client?.serviceType === 'videos' ? 'selected' : ''}>Videos</option><option value="posters" ${client?.serviceType === 'posters' ? 'selected' : ''}>Posters</option><option value="both" ${!client?.serviceType || client?.serviceType === 'both' ? 'selected' : ''}>Both</option></select></label></div><button class="primary" type="submit">${client ? 'Save client' : 'Add client'}</button></form>`
}
function targetForm(client, target) {
  const month = target?.month || state.snapshot.today.slice(0, 7),
    type = target?.contentType || client.serviceType || 'both'
  return `<form data-form="target" data-client-id="${esc(client.id)}"><div class="form-grid">${input('month', 'Month', 'month', month, 'required')}<label class="field"><span>Content type</span><select name="contentType" required><option value="videos" ${type === 'videos' ? 'selected' : ''}>Videos</option><option value="posters" ${type === 'posters' ? 'selected' : ''}>Posters</option><option value="both" ${type === 'both' ? 'selected' : ''}>Both</option></select></label>${input('requiredCount', 'Monthly target', 'number', target?.requiredCount ?? 0, 'required min="0" max="100000"')}${input('postedCount', 'Posted so far', 'number', target?.postedCount ?? 0, 'required min="0" max="100000"')}</div><button class="small" type="submit">Save monthly target</button></form>`
}
function clients() {
  const targets = arr(state.snapshot.targets),
    month = state.snapshot.today.slice(0, 7)
  return `<div class="page-heading"><div><p class="eyebrow">Accounts</p><h1>Clients</h1><p class="muted">Set monthly delivery targets by content type. The same clients are available when assigning work.</p></div></div>${section('Add client', clientForm())}${section(
    'Clients',
    arr(state.snapshot.clients)
      .map((c) => {
        const target = targets.find((t) => t.clientId === c.id && t.month === month)
        const progress = target ? `${target.postedCount}/${target.requiredCount} posted` : 'No target set'
        return `<div class="list-item"><div class="split"><div><strong>${esc(c.name)}</strong><p>${esc(serviceTypeLabel(c.serviceType))} · ${esc(c.service)}</p><small>${esc(progress)}</small></div>${statusTag(c.active ? 'Active' : 'Archived')}</div>${c.active ? `<div class="actions">${btn('Edit', 'client-edit', c.id, 'small')}${btn('Set target', 'target-edit', c.id, 'small')}${btn('Archive', 'client-archive', c.id, 'small danger')}</div>` : ''}${c.active ? `<div class="target-editor">${targetForm(c, target)}</div>` : ''}</div>`
      })
      .join('') || empty('No clients yet.'),
  )}`
}
function adminTasks() {
  const s = state.snapshot
  const active = arr(s.employees).filter((e) => e.active && (e.role === 'Employee' || e.role === 'Admin'))
  const clients = arr(s.clients).filter((c) => c.active)
  const clientOptions = clients.map((c) => ({ ...c, name: `${c.name} · ${serviceTypeLabel(c.serviceType)}` }))
  return `<div class="page-heading"><div><p class="eyebrow">Work management</p><h1>Assignments</h1></div></div>${section('Assign a task', `<form data-form="task"><div class="form-grid">${input('title', 'Task title', 'text', '', 'required maxlength="200"')}${select('assigneeId', 'Assigned employee / admin', active)}${select('clientId', 'Client', clientOptions)}<label class="field"><span>Job function</span><select name="jobFunction" required disabled><option value="">Select an assignee first</option></select><small id="function-help" class="fine">Every active employee and admin can receive any work type.</small></label>${input('deadline', 'Deadline · Asia/Kolkata (IST)', 'datetime-local', '', 'required')}<label class="field"><span>Priority</span><select name="priority"><option>Normal</option><option>High</option><option>Low</option></select></label></div>${area('description', 'Description', '', 'rows="3"')}<button class="primary" type="submit">Create task</button></form>`)}${section(
    'Assignments by month',
    `<div id="assignment-planning">${assignmentContent()}</div>`,
  )}`
}
function reviews() {
  return `<div class="page-heading"><div><p class="eyebrow">Quality control</p><h1>Review queue</h1></div></div>${section(
    'Awaiting approval',
    sortTasks(arr(state.snapshot.tasks).filter((t) => t.state === 'Completed'))
      .map((t) => taskCard(t))
      .join('') || empty('No completed tasks awaiting review.'),
  )}`
}
function notes() {
  const recipients = arr(state.snapshot.employees).filter(
    (e) => e.active && (e.role === 'Employee' || e.role === 'Admin'),
  )
  const recipientFields = `<fieldset><legend>Recipients</legend><p class="muted">Leave everyone unselected to send to all active Admins and Employees; select names to target only those people.</p><div class="check-grid">${recipients.map((e) => `<label class="check"><input type="checkbox" name="recipientIds" value="${esc(e.id)}" aria-label="${esc(e.name)}"><span>${esc(e.name)} <small class="tag" aria-hidden="true">${esc(e.role)}</small></span></label>`).join('')}</div></fieldset>`
  return `<div class="page-heading"><div><p class="eyebrow">Communication</p><h1>Notes & broadcasts</h1></div></div><div class="grid"><div>${section('Post a note', `<form data-form="note">${area('text', 'Note', '', 'required rows="4"')}${recipientFields}<button class="primary" type="submit">Publish note</button></form>`)}</div><div>${section('Send announcement', `<form data-form="broadcast">${input('title', 'Title', 'text', '', 'required')}${area('text', 'Message', '', 'required rows="4"')}${recipientFields}<button class="primary" type="submit">Send to inbox</button></form><p class="fine">Browser push is optional; every announcement stays in the inbox.</p>`)}</div></div>${section(
    'Published notes',
    `<div id="notes-items">${noteItems(state.snapshot.notes, true)}</div>`,
  )}`
}
function noteItems(notes, management) {
  const list = management ? sortNewest(notes) : sortNewest(notes).slice(0, 5)
  return (
    list
      .map((n) => {
        const author = senderIdentity(noteAuthor(n)) || 'Sender unavailable'
        return `<div class="list-item"><p>${esc(n.text)}</p><small>${author} · ${fmtDateTime(n.createdAt)}${management ? ` · ${n.recipientIds?.length ? `${n.recipientIds.length} selected` : 'Everyone'}` : ''}</small>${management ? `<div class="actions">${btn('Delete note', 'note-delete', n.id, 'small danger')}</div>` : ''}</div>`
      })
      .join('') || empty('No notes yet.')
  )
}
function syncNotes(notes) {
  const container = document.querySelector('#notes-items')
  if (!container || container.contains(document.activeElement)) return
  const markup = noteItems(notes, state.view === 'notes')
  if (container.innerHTML !== markup) container.innerHTML = markup
}
function normalizeAnalytics(data) {
  return {
    ...data,
    summary: { ...data.summary, onTimeRate: (Number(data.summary?.onTimeRate) || 0) * 100 },
    employees: arr(data.employees).map((e) => ({ ...e, onTimeRate: (Number(e.onTimeRate) || 0) * 100 })),
  }
}
function trendChart(rows) {
  return renderTrendChart(rows, arr(state.analytics?.trendBreakdown), arr(state.analytics?.assignmentTrend))
}
function analyticsQuickFilters() {
  const selected = state.analyticsQuickRange
  return `<div class="analytics-quick-filters" role="group" aria-label="Quick chart date filters"><span class="analytics-quick-label">Chart range</span><div class="analytics-quick-options">${analyticsQuickPresets.map(([id, label]) => `<button type="button" class="analytics-quick-filter${selected === id ? ' is-active' : ''}" data-action="analytics-quick-filter" data-preset="${id}" aria-pressed="${selected === id}">${label}</button>`).join('')}</div><span class="fine">24 hours uses today’s Asia/Kolkata business date.</span></div>`
}
function analyticsView() {
  const a = state.analytics,
    f = state.filters,
    emp = arr(state.snapshot.employees),
    cli = arr(state.snapshot.clients)
  const period = f.period || 'all'
  const label =
    period === 'month'
      ? `Month: ${f.month || '—'}`
      : period === 'year'
        ? `Year: ${f.year || '—'}`
        : period === 'custom'
          ? `Custom range: ${f.from || '—'} to ${f.to || '—'}`
          : 'All time'
  const scope = [
    f.employeeId &&
      `Team member: ${personName(
        emp.find((e) => String(e.id) === String(f.employeeId)),
        f.employeeId,
      )}`,
    f.clientId && `Client: ${esc(cli.find((c) => String(c.id) === String(f.clientId))?.name || f.clientId)}`,
    f.jobFunction && `Function: ${esc(f.jobFunction)}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const hasTimeline = arr(a?.trend).length || arr(a?.assignmentTrend).length
  return `<div class="page-heading"><div><p class="eyebrow">Reporting</p><h1>Performance</h1><p class="muted">Saved records for the selected period; historical reports can change as records are updated.</p></div></div>${section(
    'Filters',
    `<form data-form="filters"><div class="form-grid"><label class="field"><span>Reporting period</span><select name="period"><option value="all" ${period === 'all' ? 'selected' : ''}>All time</option><option value="month" ${period === 'month' ? 'selected' : ''}>Month</option><option value="year" ${period === 'year' ? 'selected' : ''}>Year</option><option value="custom" ${period === 'custom' ? 'selected' : ''}>Custom date range</option></select></label>${input('month', 'Month', 'month', f.month || '')}${input('year', 'Year', 'number', f.year || '', 'min="2000" max="2100"')}${input('from', 'From', 'date', f.from || '')}${input('to', 'To', 'date', f.to || '')}${select(
      'employeeId',
      'Team member',
      emp.map((person) => ({ ...person, name: `${person.name} · ${person.role === 'Admin' ? 'Admin' : 'Employee'}` })),
      f.employeeId,
      false,
    )}${select('clientId', 'Client', cli, f.clientId, false)}<label class="field"><span>Job function</span><select name="jobFunction">${options(
      jobFunctions.map((j) => ({ id: j, name: j })),
      f.jobFunction,
      'All functions',
    )}</select></label></div><p class="fine" aria-live="polite">${esc(label)}${scope ? ` · ${scope}` : ''}</p><div class="actions"><button class="primary" type="submit">Apply filters</button>${btn('Download Excel', 'export', '', 'small')}</div></form>`,
  )}${
    a
      ? section(
          'Team summary',
          `<div class="metrics analytics-kpis">${[
            ['workCount', 'Work'],
            ['reworkCount', 'Rework'],
            ['completed', 'Completed'],
            ['approved', 'Approved'],
          ]
            .map(([k, v]) => `<div class="metric"><span>${v}</span><strong>${esc(a.summary?.[k] ?? 0)}</strong></div>`)
            .join('')}</div>`,
        )
      : empty('No report loaded yet. Apply filters to view saved records.')
  }${a ? section('Completed work over time', `${analyticsQuickFilters()}${hasTimeline ? trendChart(arr(a.trend)) : empty('No completions in this range.')}`) : ''}${
    a
      ? section(
          'Team attendance & work',
          arr(a.employees).length
            ? employeeChart(
                a.employees,
                (person) => `<span class="employee-name">${personName(profileFor(person.id), person.name)}</span>`,
                (person) =>
                  photoAvatar(
                    {
                      name: person.name,
                      profile: { photoDataUrl: safeProfilePhoto(profileFor(person.id)?.photoDataUrl) },
                    },
                    'employee-avatar',
                  ),
              )
            : empty('No team member records for these filters.'),
        )
      : ''
  }`
}

let priorFocus
let drawerFocus
function setDrawer(open, restore = true) {
  if (open && !matchMedia('(max-width: 900px)').matches) return
  if (open) drawerFocus = document.activeElement
  state.drawer = open
  const sidebar = document.querySelector('#sidebar')
  if (!sidebar) return
  sidebar.classList.toggle('open', open)
  sidebar.inert = !open && matchMedia('(max-width: 900px)').matches
  document.querySelector('.work').inert = open
  document.querySelector('.scrim').classList.toggle('visible', open)
  document.querySelector('.menu').setAttribute('aria-expanded', String(open))
  if (open) sidebar.querySelector('.side-close').focus({ preventScroll: true })
  else if (restore) drawerFocus?.focus({ preventScroll: true })
}
const loginClock = (value) =>
  value && Number.isFinite(Date.parse(value))
    ? new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(value))
    : '—'
function clearTodayAttendance() {
  document.querySelectorAll('[data-today-login]').forEach((node) => {
    const value = node.querySelector('strong')
    if (value) value.textContent = '—'
  })
  document.querySelectorAll('[data-today-duration]').forEach((node) => {
    node.textContent = node.textContent.replace(/^\d+h \d+m/, '0h 0m')
  })
  document.querySelectorAll('[data-today-work]').forEach((node) => {
    const value = node.querySelector('strong')
    if (value) value.textContent = '0h 0m'
  })
}
function syncTodayAttendance() {
  if (state.snapshot?.serverNow && todayLoginDayChanged(state.snapshot.serverNow, Date.now() + state.serverOffset))
    clearTodayAttendance()
}
function syncLiveAttendance() {
  if (state.view !== 'analytics' || !state.analytics) return
  const people = new Map(arr(state.analytics.employees).map((person) => [String(person.id), person]))
  document.querySelectorAll('[data-attendance-employee]').forEach((node) => {
    const person = people.get(node.dataset.attendanceEmployee)
    if (!person) return
    const avatar = node.querySelector('.employee-avatar-wrap')
    let indicator = avatar?.querySelector('.online-dot')
    if (person.online && avatar && !indicator) {
      indicator = document.createElement('span')
      indicator.className = 'online-dot'
      indicator.setAttribute('role', 'img')
      indicator.setAttribute('aria-label', 'Online')
      indicator.title = 'Online'
      avatar.append(indicator)
    } else if (!person.online) indicator?.remove()
  })
  document.querySelectorAll('[data-today-login]').forEach((node) => {
    const person = people.get(node.dataset.todayLogin)
    if (person) {
      const value = node.querySelector('strong')
      if (value) value.textContent = loginClock(person.todayFirstLoginAt)
    }
  })
  document.querySelectorAll('[data-today-duration]').forEach((node) => {
    const person = people.get(node.dataset.todayDuration)
    if (person) {
      const capHour =
        Number(person.todayLoginCapHour) === 19
          ? 19
          : Number(person.todayLoginCapHour) === 17.5
            ? 17.5
            : Number(person.inProgress) > 0
              ? 19
              : 17.5
      const capLimit = capHour * 3600
      const capLabel = capHour === 19 ? 'capped 19:00' : 'capped 17:30'
      node.textContent = node.textContent
        .replace(/^\d+h \d+m/, duration(Math.min(Number(person.todayLoginSeconds) || 0, capLimit)))
        .replace(/capped \d{2}:\d{2}/, capLabel)
    }
  })
  document.querySelectorAll('[data-today-work]').forEach((node) => {
    const person = people.get(node.dataset.todayWork)
    if (person) {
      const value = node.querySelector('strong')
      if (value) value.textContent = duration(Number(person.todayWorkSeconds) || 0)
    }
  })
  syncTodayAttendance()
}
async function loadAnalytics({ liveOnly = false } = {}) {
  if (liveOnly && !state.analytics) return
  const sequence = ++state.analyticsSequence,
    user = state.user?.id,
    csrf = state.csrf,
    day = state.snapshot?.today
  const filters = { ...state.filters }
  try {
    const report = await json(`/analytics?${new URLSearchParams(filters)}`, {
      headers: liveOnly ? { 'X-Portal-Live': 'attendance' } : {},
    })
    if (
      state.user?.id !== user ||
      state.csrf !== csrf ||
      state.view !== 'analytics' ||
      sequence !== state.analyticsSequence ||
      day !== state.snapshot?.today ||
      JSON.stringify(filters) !== JSON.stringify(state.filters)
    )
      return
    if (liveOnly) {
      if (!report.liveOnly || report.today !== day) return
      const live = new Map(arr(report.employees).map((person) => [String(person.id), person]))
      const scoped = ['employeeId', 'clientId', 'jobFunction', 'state'].some((key) => filters[key])
      const identityChanged = state.analytics.employees.some(({ id, name, role }) => {
        const current = live.get(String(id))
        return !current || current.name !== name || current.role !== role
      })
      if (identityChanged || (!scoped && live.size !== state.analytics.employees.length)) {
        await loadAnalytics()
        return
      }
      const liveFields = ['todayFirstLoginAt', 'todayLoginSeconds', 'todayWorkSeconds', 'todayLoginCapHour', 'online']
      state.analytics.employees = state.analytics.employees.map((person) => {
        const livePerson = live.get(String(person.id))
        if (!livePerson) return person
        return { ...person, ...Object.fromEntries(liveFields.map((field) => [field, livePerson[field]])) }
      })
      syncLiveAttendance()
      return
    }
    state.analytics = normalizeAnalytics(report)
    const previous = document.querySelector('form[data-form="filters"]')
    const fields = previous ? [...previous.elements].filter((el) => el.name).map((el) => [el.name, el.value]) : []
    const focused = previous?.contains(document.activeElement) ? document.activeElement.name : null
    shell()
    const current = document.querySelector('form[data-form="filters"]')
    for (const [name, value] of fields) if (current?.elements[name]) current.elements[name].value = value
    if (focused) current?.elements[focused]?.focus({ preventScroll: true })
  } catch (err) {
    if (!err.sessionExpired && state.user?.id === user) flash(err.message, true)
  }
}
async function applyAnalyticsFilters(filters, button, quickRange = '') {
  state.busy = true
  button.disabled = true
  const user = state.user.id,
    csrf = state.csrf,
    sequence = ++state.analyticsSequence
  try {
    const result = normalizeAnalytics(await json(`/analytics?${new URLSearchParams(filters)}`))
    if (
      state.user?.id !== user ||
      state.csrf !== csrf ||
      state.view !== 'analytics' ||
      sequence !== state.analyticsSequence
    )
      return
    state.filters = filters
    state.analyticsQuickRange = quickRange
    state.analytics = result
    state.error = ''
    shell()
  } catch (err) {
    if (!err.sessionExpired && state.user?.id === user) {
      flash(err.message, true)
      button.disabled = false
    }
  } finally {
    state.busy = false
  }
}
// Refresh live values without replacing forms, moving focus, or discarding unsaved input.
function syncDailyStatuses(snapshot) {
  const daily = document.querySelector('#daily-status')
  if (daily) {
    daily.setAttribute('aria-live', 'polite')
    daily.setAttribute('aria-atomic', 'true')
    updateDailyTag(daily.querySelector('.tag'), snapshot.updateStatus?.status)
    let detail = daily.querySelector('.tag').nextSibling
    if (!detail) detail = daily.appendChild(document.createTextNode(''))
    const due =
      snapshot.updateStatus?.status !== 'exempt' && snapshot.updateStatus?.deadline
        ? ` Due ${fmtDateTime(snapshot.updateStatus.deadline)}`
        : ''
    if (detail.textContent !== due) detail.textContent = due
  }
  document.querySelectorAll('[data-update-employee]').forEach((row) => {
    const employee = arr(snapshot.employees).find((e) => String(e.id) === row.dataset.updateEmployee)
    if (!employee) return
    const update = arr(snapshot.updates).find(
      (u) => String(u.employeeId) === String(employee.id) && u.date === snapshot.today,
    )
    const tag = row.querySelector('.tag')
    tag.setAttribute('aria-live', 'polite')
    updateDailyTag(tag, employee.updateStatus?.status || (update ? 'submitted' : 'pending'))
    row.querySelector('.update-text').textContent = update?.text || 'No update submitted yet.'
  })
}
async function pollSnapshot() {
  if (
    snapshotPolling ||
    !state.user ||
    !state.snapshot ||
    state.user.mustChangePassword ||
    state.busy ||
    document.hidden ||
    document.querySelector('#modal:open')
  )
    return
  const user = state.user.id,
    csrf = state.csrf,
    previousSnapshot = state.snapshot
  snapshotPolling = true
  try {
    const headers = Number.isSafeInteger(previousSnapshot.revision)
      ? { 'X-Portal-Revision': `${previousSnapshot.revision}:${user}` }
      : {}
    const result = await json('/snapshot', { headers })
    if (state.user?.id !== user || state.csrf !== csrf || state.snapshot !== previousSnapshot) return
    let snapshot = result
    if (result.partial) {
      const merge = (rows, changes) => {
        const byId = new Map(changes.map((item) => [item.id, item]))
        return rows.map((row) => (byId.has(row.id) ? { ...row, ...byId.get(row.id) } : row))
      }
      snapshot = {
        ...previousSnapshot,
        serverNow: result.serverNow,
        today: result.today,
        updateStatus: result.updateStatus,
        tasks: merge(previousSnapshot.tasks, result.tasks),
        employees: merge(previousSnapshot.employees, result.employees),
      }
    }
    announceInbox(snapshot.notifications)
    const previousDay = state.snapshot.today
    state.snapshot = snapshot
    state.user = snapshot.user
    state.serverOffset = serverOffset(snapshot.serverNow)
    if (snapshot.today !== previousDay) clearTodayAttendance()
    const taskMap = new Map(arr(snapshot.tasks).map((task) => [String(task.id), task]))
    document.querySelectorAll('[data-task-id]').forEach((card) => {
      const task = taskMap.get(card.dataset.taskId)
      if (!task) return
      if (card.querySelector('.task-top .tag')?.textContent !== task.state && !card.contains(document.activeElement)) {
        const template = document.createElement('template')
        template.innerHTML = taskCard(task, card.dataset.readonly === 'true')
        card.replaceWith(template.content.firstElementChild)
        return
      }
      const overdue = Boolean(task.overdue && ['Assigned', 'In-progress'].includes(task.state))
      card.classList.toggle('overdue', overdue)
      const tone = taskStateClass(task)
      for (const name of [
        'task-state--assigned',
        'task-state--in-progress',
        'task-state--completed',
        'task-state--approved',
        'task-state--overdue',
        'task-state--other',
      ])
        card.classList.toggle(name, name === tone)
      const indicator = card.querySelector('.overdue-label')
      if (indicator) indicator.hidden = !overdue
      const timer = card.querySelector('.task-duration')
      if (timer) timer.textContent = `Working time ${duration(task.workSeconds)}`
      const tag = card.querySelector('.task-top .tag')
      if (tag) {
        tag.textContent = task.state
        tag.className = `tag ${tone}`
      }
    })
    syncTaskOrder(snapshot)
    syncPlanning(previousSnapshot, snapshot)
    syncInbox(snapshot.notifications)
    syncNotes(snapshot.notes)
    glimpses.sync()
    syncDailyStatuses(snapshot)
    syncTodayAttendance()
    if (state.view === 'analytics' && !state.busy && !document.querySelector('#modal:open'))
      loadAnalytics({ liveOnly: true })
  } catch (err) {
    if (err.sessionExpired) return /* Keep existing values until explicit refresh. */
  } finally {
    snapshotPolling = false
  }
}
function syncTaskOrder(snapshot) {
  let container,
    tasks,
    nodeFor,
    anchor = null
  if (state.view === 'tasks' || state.view === 'team-tasks') {
    container = document.querySelector('.task-list')
    tasks = tasksForView(arr(snapshot.tasks), state.user, state.view === 'team-tasks')
    if (state.view === 'team-tasks')
      tasks = filterTasksByPeriod(tasks, teamTaskDateRange(snapshot.today, state.teamFilter))
    nodeFor = (card) => card
  } else if (state.view === 'dashboard' || state.view === 'reviews') {
    const heading = state.view === 'dashboard' ? (admin() ? 'Review queue' : 'My current tasks') : 'Awaiting approval'
    container = [...document.querySelectorAll('.panel')].find(
      (panel) => panel.querySelector('.panel-head h2')?.textContent === heading,
    )
    tasks =
      state.view === 'dashboard'
        ? sortTasks(
            admin()
              ? arr(snapshot.tasks).filter((t) => t.state === 'Completed')
              : arr(snapshot.tasks).filter((t) => t.assigneeId === state.user.id && t.state !== 'Approved'),
          ).slice(0, 6)
        : arr(snapshot.tasks).filter((t) => t.state === 'Completed')
    nodeFor = (card) => card
    anchor = container?.querySelector('.panel-head')
  } else return
  if (!container || container.contains(document.activeElement)) return
  const sorted = sortTasks(tasks)
  const existing = new Map(
    [...container.querySelectorAll('[data-task-id]')].map((card) => [card.dataset.taskId, nodeFor(card)]),
  )
  const keep = new Set(sorted.map((task) => String(task.id)))
  for (const [id, node] of existing) if (!keep.has(id)) node.remove()
  container.querySelector('.empty')?.remove()
  for (let index = sorted.length - 1; index >= 0; index--) {
    const task = sorted[index]
    const id = String(task.id)
    let node = existing.get(id)
    if (!node) {
      const template = document.createElement('template')
      template.innerHTML = taskCard(task, state.view === 'team-tasks')
      node = template.content.firstElementChild
    }
    const next = index + 1 < sorted.length ? existing.get(String(sorted[index + 1].id)) : null
    container.insertBefore(node, next || (anchor ? anchor.nextSibling : null))
    existing.set(id, node)
  }
  if (!sorted.length && !container.querySelector('.empty'))
    container.insertAdjacentHTML(
      'beforeend',
      empty(state.view === 'reviews' ? 'No completed tasks awaiting review.' : 'No tasks to show.'),
    )
}
function modal(title, body) {
  const d = document.querySelector('#modal')
  if (!d.open) priorFocus = document.activeElement
  document.querySelector('#modal-body').innerHTML =
    `<h2 id="modal-title">${esc(title)}</h2><div id="modal-feedback" class="feedback" role="alert" tabindex="-1"></div>${body}`
  d.showModal()
  d.querySelector('input,textarea,button')?.focus()
}
function closeModal() {
  const d = document.querySelector('#modal')
  if (d?.open) d.close()
  restoreModalFocus()
}
function restoreModalFocus() {
  if (priorFocus?.isConnected) return priorFocus.focus({ preventScroll: true })
  if (!priorFocus?.dataset.action) return
  const target = [...root.querySelectorAll('[data-action]')].find(
    (node) => node.dataset.action === priorFocus.dataset.action && node.dataset.id === priorFocus.dataset.id,
  )
  target?.focus({ preventScroll: true })
}
async function refresh(message) {
  if (!(await load())) return
  state.message = message || ''
  state.error = ''
  shell()
  if (!state.push) await checkPush()
}
async function runWrite(payload, button, message, close = false) {
  if (state.busy) return
  const user = state.user?.id,
    csrf = state.csrf
  state.busy = true
  button.disabled = true
  state.message = 'Saving…'
  state.error = ''
  const pending = document.querySelector('#modal:open #modal-feedback') || document.querySelector('#feedback')
  if (pending) {
    pending.textContent = 'Saving…'
    pending.className = 'feedback'
  }
  try {
    await post('/actions', payload)
    if (state.user?.id !== user || state.csrf !== csrf) return
    if (close) closeModal()
    await refresh(message)
    if (close) restoreModalFocus()
  } catch (err) {
    if (!err.sessionExpired && state.user?.id === user && state.csrf === csrf) {
      flash(err.message, true)
      button.disabled = false
    }
  } finally {
    state.busy = false
  }
}
const values = (form) => Object.fromEntries(new FormData(form).entries())
const recipients = (form) => new FormData(form).getAll('recipientIds')
function confirmModal(title, message, action, id, version) {
  const confirm = btn(
    action === 'task-delete' ? 'Delete task' : 'Confirm',
    'confirm-' + action,
    id,
    action === 'task-delete' ? 'danger' : 'primary',
  )
  modal(
    title,
    `<p>${esc(message)}</p><div class="actions">${btn('Cancel', 'close-modal')}${version === undefined ? confirm : confirm.replace('<button ', `<button data-version="${esc(version)}" `)}</div>`,
  )
}
async function handleAction(button) {
  const action = button.dataset.action,
    id = button.dataset.id
  if (action === 'inbox-open' || action === 'inbox-dismiss') {
    clearTimeout(inboxPopupTimer)
    state.notificationPopup = null
    renderInboxPopup()
    if (action === 'inbox-open' && state.view !== 'notifications') location.hash = 'notifications'
    else document.querySelector('#main')?.focus({ preventScroll: true })
    return
  }
  if (action === 'register') {
    if (!state.user) register()
    return
  }
  if (action === 'photo-cancel') {
    if (state.view !== 'profile' || state.photoBusy || state.busy) return
    clearPendingPhoto()
    state.photoNotice = 'Changes cancelled. Your saved photo has not changed.'
    syncPhotoControls()
    document.querySelector('#profile-photo-input')?.focus()
    return
  }
  if (action === 'photo-edit') {
    if (state.view !== 'profile' || state.photoBusy || state.busy) return
    try {
      const source = photoSource()
      if (source) stagePhoto(source, state.photoFile ? state.photoCrop : { zoom: 1, x: 0.5, y: 0.5 })
    } catch (error) {
      state.photoNotice = error.message
      syncPhotoControls()
    }
    return
  }
  if (action === 'photo-remove' || action === 'photo-save') {
    if (state.view !== 'profile' || state.photoBusy || state.busy) return
    const photo = action === 'photo-remove' ? null : state.photo
    if (photo === undefined || (photo === null && action !== 'photo-remove')) return
    const user = state.user.id,
      csrf = state.csrf,
      token = state.photoToken
    const isCurrent = () =>
      state.user?.id === user && state.csrf === csrf && state.photoToken === token && state.view === 'profile'
    state.photoBusy = true
    state.photoNotice = action === 'photo-remove' ? 'Removing photo…' : 'Saving photo…'
    syncPhotoControls()
    try {
      await post('/actions', { type: 'profile.photo', photo })
      if (!isCurrent()) return
      state.user.profile = { ...state.user.profile, photoDataUrl: photo }
      if (state.snapshot?.user) state.snapshot.user.profile = state.user.profile
      const selfGlimpse = profileFor(user)
      if (selfGlimpse) selfGlimpse.photoDataUrl = photo
      glimpses.sync()
      clearPendingPhoto()
      state.photoNotice = action === 'photo-remove' ? 'Profile photo removed.' : 'Profile photo saved.'
      syncPhotoControls()
      const avatar = document.querySelector('.identity-avatar')
      if (avatar) avatar.outerHTML = photoAvatar(state.user, 'identity-avatar')
      document.querySelector('#profile-photo-input')?.focus()
    } catch (err) {
      if (isCurrent() && !err.sessionExpired) state.photoNotice = err.message
    } finally {
      if (isCurrent()) {
        state.photoBusy = false
        syncPhotoControls()
      }
    }
    return
  }
  if (action === 'sign-in') {
    if (!state.user) {
      state.error = ''
      login()
      root.querySelector('[name="email"]')?.focus()
    }
    return
  }
  if (action === 'drawer') {
    setDrawer(!state.drawer)
    return
  }
  if (action === 'theme-toggle') {
    state.theme = state.theme === 'dark' ? 'light' : 'dark'
    syncThemeControls()
    return
  }
  if (action === 'refresh') {
    button.disabled = true
    try {
      await refresh('Workspace refreshed.')
      if (state.view === 'analytics') await loadAnalytics()
    } catch (err) {
      flash(err.message, true)
      button.disabled = false
    }
    return
  }
  if (action === 'analytics-quick-filter') {
    if (state.view !== 'analytics' || state.busy) return
    const preset = button.dataset.preset
    try {
      const quick = analyticsPresetFilters(preset, state.snapshot?.today)
      const filters = Object.fromEntries(
        Object.entries({
          ...quick,
          employeeId: state.filters.employeeId,
          clientId: state.filters.clientId,
          jobFunction: state.filters.jobFunction,
        }).filter(([, value]) => value),
      )
      await applyAnalyticsFilters(filters, button, preset)
    } catch (err) {
      flash(err.message, true)
    }
    return
  }
  if (action === 'close-modal') {
    closeModal()
    return
  }
  if (action === 'show-password') {
    const field = document.querySelector('[name="password"]')
    if (field) {
      field.type = field.type === 'password' ? 'text' : 'password'
      button.textContent = field.type === 'password' ? 'Show password' : 'Hide password'
      button.setAttribute('aria-pressed', field.type !== 'password')
    }
    return
  }
  if (action === 'logout') {
    button.disabled = true
    glimpses.close()
    try {
      await post('/logout', {})
      clearPendingPhoto()
      state.user = null
      state.csrf = ''
      state.snapshot = null
      resetPlanning()
      state.push = null
      state.analytics = null
      state.analyticsQuickRange = ''
      state.analyticsSequence++
      state.error = ''
      login()
    } catch (err) {
      flash(err.message, true)
      button.disabled = false
    }
    return
  }
  if (action === 'employee-edit') {
    const person = arr(state.snapshot.employees).find((e) => e.id === id)
    if (person) modal('Edit employee', employeeForm(person))
    return
  }
  if (action === 'designation-edit') {
    const person = arr(state.snapshot.employees).find((e) => e.id === id)
    if (admin() && person)
      modal(
        'Edit designation',
        `<form data-form="designation" data-id="${esc(id)}">${input('designation', 'Designation', 'text', person.designation || 'Admin', 'required')}<button class="primary" type="submit">Save designation</button></form>`,
      )
    return
  }
  if (action === 'registration-approve' || action === 'registration-reject') {
    if (!admin()) return
    const registration = arr(state.snapshot.registrations).find((r) => String(r.id) === id && r.status === 'Pending')
    if (!registration) return
    if (action === 'registration-reject') {
      confirmModal(
        'Reject registration',
        `Reject the request from ${registration.name} (${registration.email})?`,
        'registration-reject',
        id,
      )
      return
    }
    modal(
      'Approve registration',
      `<p class="muted">Approve ${esc(registration.name)} (${esc(registration.email)}) and assign employee details.</p><form data-form="registration-approve" data-id="${esc(id)}">${input('employeeId', 'Employee ID', 'text', '', 'required')}<fieldset><legend>Job functions</legend><div class="check-grid">${jobFunctions.map((j) => `<label class="check"><input type="checkbox" name="jobFunctions" value="${esc(j)}"><span>${esc(j)}</span></label>`).join('')}</div></fieldset><button class="primary" type="submit">Approve registration</button></form>`,
    )
    return
  }
  if (action === 'confirm-registration-reject') {
    if (admin() && arr(state.snapshot.registrations).some((r) => String(r.id) === id && r.status === 'Pending'))
      await runWrite({ type: 'registration.reject', id }, button, 'Registration rejected.', true)
    return
  }
  if (action === 'client-edit') {
    const client = arr(state.snapshot.clients).find((c) => c.id === id)
    if (client) modal('Edit client', clientForm(client))
    return
  }
  if (action === 'calendar-prev' || action === 'calendar-next') {
    state.calendarMonth = shiftMonth(
      state.calendarMonth || state.snapshot.today.slice(0, 7),
      action === 'calendar-next' ? 1 : -1,
    )
    state.calendarDate = `${state.calendarMonth}-01`
    state.calendarSummary = ''
    redrawPlanning(document.querySelector('#calendar-planning'), calendarContent())
    return
  }
  if (action === 'calendar-today' || action === 'calendar-day') {
    state.calendarDate = action === 'calendar-today' ? state.snapshot.today : id
    state.calendarMonth = state.calendarDate.slice(0, 7)
    state.calendarSummary = ''
    redrawPlanning(document.querySelector('#calendar-planning'), calendarContent())
    return
  }
  if (action === 'calendar-summary') {
    if (!['overdue', 'today', 'next'].includes(id)) return
    state.calendarSummary = id
    redrawPlanning(document.querySelector('#calendar-planning'), calendarContent())
    return
  }
  if (action === 'calendar-task') {
    const task = arr(state.snapshot.tasks).find((task) => String(task.id) === id)
    if (!task) return
    const readonly = !admin() && task.assigneeId !== state.user.id
    modal(
      'Task details',
      `${taskCard(task, readonly)}<p class="fine">Priority: ${esc(task.priority || 'Normal')} · Deadline in IST${readonly ? ' · Read-only team task' : ''}</p>${admin() ? btn('Adjust deadline', 'deadline', task.id, 'small') : ''}${btn('Close', 'close-modal', '', 'small')}`,
    )
    return
  }
  if (action === 'target-edit') {
    const client = arr(state.snapshot.clients).find((c) => c.id === id)
    const target = arr(state.snapshot.targets).find(
      (t) => t.clientId === id && t.month === state.snapshot.today.slice(0, 7),
    )
    if (admin() && client) modal('Set monthly target', targetForm(client, target))
    return
  }
  if (action === 'event-new') {
    if (admin()) modal('Add calendar event', eventForm())
    return
  }
  if (action === 'event-edit') {
    const event = arr(state.snapshot.calendarEvents).find((e) => e.id === id)
    if (admin() && event) modal('Edit calendar event', eventForm(event))
    return
  }
  if (action === 'event-delete') {
    if (admin()) confirmModal('Delete calendar event', 'This event will be removed for everyone.', 'event-delete', id)
    return
  }
  if (action === 'note-delete') {
    if (admin())
      confirmModal(
        'Delete note',
        'This removes the published note. Existing notifications stay in employee inboxes.',
        'note-delete',
        id,
      )
    return
  }
  if (action === 'employee-reset') {
    if (!admin() || !arr(state.snapshot.employees).some((e) => String(e.id) === id && e.role === 'Employee')) return
    modal(
      'Reset portal password',
      `<p class="muted">Confirm resetting this employee’s password. This revokes existing sessions and device alerts, requires a password change on next sign-in, and does not activate an inactive account.</p><form data-form="reset" data-role="Employee" data-id="${esc(id)}">${input('password', 'Replacement temporary password', 'password', '', 'required minlength="12" autocomplete="new-password"')}<button class="primary" type="submit">Reset password</button></form>`,
    )
    return
  }
  if (action === 'admin-reset') {
    if (
      !admin() ||
      id === String(state.user.id) ||
      !arr(state.snapshot.employees).some((e) => String(e.id) === id && e.role === 'Admin')
    )
      return
    modal(
      'Reset admin password',
      `<p class="muted">Confirm resetting this Admin’s password. This revokes existing sessions and device alerts, requires a password change on next sign-in, and does not activate an inactive account.</p><form data-form="reset" data-role="Admin" data-id="${esc(id)}">${input('password', 'Replacement temporary password', 'password', '', 'required minlength="12" autocomplete="new-password"')}<button class="primary" type="submit">Reset password</button></form>`,
    )
    return
  }
  if (action === 'employee-reactivate' || action === 'admin-reactivate') {
    if (!admin()) return
    const role = action === 'admin-reactivate' ? 'Admin' : 'Employee'
    const person = arr(state.snapshot.employees).find((e) => String(e.id) === id && e.role === role && !e.active)
    if (person)
      confirmModal(
        `Reactivate ${role.toLowerCase()}`,
        `Restore ${person.name}’s ${role} access? Their current password requirements still apply.`,
        action,
        id,
      )
    return
  }
  if (action === 'employee-deactivate') {
    confirmModal(
      'Deactivate employee',
      'Access will be revoked. Review unfinished assignments before continuing. Historical records remain available.',
      'deactivate',
      id,
    )
    return
  }
  if (action === 'admin-deactivate') {
    if (!admin() || !arr(state.snapshot.employees).some((e) => String(e.id) === id && e.role === 'Admin' && e.active))
      return
    confirmModal(
      'Deactivate admin account',
      'Access will be revoked and the account will become inactive. If this is the final active Admin, the server will keep the account active.',
      'admin-deactivate',
      id,
    )
    return
  }
  if (action === 'client-archive') {
    confirmModal('Archive client', 'The client will be archived while historical tasks remain.', 'archive', id)
    return
  }
  if (action === 'confirm-deactivate') {
    await runWrite({ type: 'employee.deactivate', id }, button, 'Employee deactivated.', true)
    return
  }
  if (action === 'confirm-admin-deactivate') {
    await runWrite({ type: 'employee.deactivate', id }, button, 'Admin account deactivated.', true)
    return
  }
  if (action === 'confirm-employee-reactivate' || action === 'confirm-admin-reactivate') {
    if (!admin()) return
    const role = action === 'confirm-admin-reactivate' ? 'Admin' : 'Employee'
    if (arr(state.snapshot.employees).some((e) => String(e.id) === id && e.role === role && !e.active))
      await runWrite({ type: `${role.toLowerCase()}.reactivate`, id }, button, `${role} reactivated.`, true)
    return
  }
  if (action === 'confirm-archive') {
    await runWrite({ type: 'client.archive', id }, button, 'Client archived.', true)
    return
  }
  if (action === 'confirm-event-delete') {
    await runWrite({ type: 'event.delete', id }, button, 'Calendar event deleted.', true)
    return
  }
  if (action === 'confirm-note-delete') {
    await runWrite({ type: 'note.delete', id }, button, 'Note deleted.', true)
    return
  }
  if (action === 'task-delete') {
    if (!admin()) return
    const task = arr(state.snapshot.tasks).find((task) => task.id === id)
    if (task)
      confirmModal(
        'Delete task',
        `Permanently delete “${task.title}”? It will be removed from assignments, calendars and reports, including its working-time and review history. This cannot be undone.`,
        action,
        id,
        task.version,
      )
    return
  }
  if (action === 'confirm-task-delete') {
    if (!admin()) return
    await runWrite({ type: 'task.delete', id, version: Number(button.dataset.version) }, button, 'Task deleted.', true)
    if (!document.querySelector('#modal:open'))
      document.querySelector('[data-assignment-filter]')?.focus({ preventScroll: true })
    return
  }
  if (action === 'deadline') {
    if (!admin()) return
    const t = arr(state.snapshot.tasks).find((x) => x.id === id)
    if (t)
      modal(
        'Adjust deadline',
        `<form data-form="deadline" data-id="${esc(id)}">${input('deadline', 'New deadline · Asia/Kolkata (IST)', 'datetime-local', kolkataInput(t.deadline), 'required')}<p class="fine">Current: ${fmtDateTime(t.deadline)} IST</p><button class="primary" type="submit">Save deadline</button></form>`,
      )
    return
  }
  if (action === 'reject') {
    modal(
      'Reject completed work',
      `<form data-form="reject" data-id="${esc(id)}">${area('reason', 'Feedback (required)', '', 'required rows="4"')}<button class="primary" type="submit">Reject and resume task</button></form>`,
    )
    return
  }
  if (action.startsWith('absence-')) {
    modal(
      `${action.endsWith('approve') ? 'Approve' : 'Reject'} request`,
      `<form data-form="absence-decision" data-id="${esc(id)}" data-status="${action.endsWith('approve') ? 'Approved' : 'Rejected'}">${area('decisionNote', 'Decision note (optional)', '', 'rows="3"')}<button class="primary" type="submit">Confirm decision</button></form>`,
    )
    return
  }
  if (action === 'approve') {
    const t = arr(state.snapshot.tasks).find((x) => x.id === id)
    if (!t) return
    modal(
      'Approve completed work',
      `<form data-form="approve" data-id="${esc(id)}"><label class="field"><span>Rating (1–5)</span><input name="rating" type="number" min="1" max="5" step="1" required></label>${area('ratingNote', 'Rating note (optional)', '', 'maxlength="1000" rows="3"')}<button class="primary" type="submit">Approve task</button></form>`,
    )
    return
  }
  if (action === 'transition') {
    const t = arr(state.snapshot.tasks).find((x) => x.id === id)
    if (!t) return
    const next = button.dataset.nextState
    await runWrite(
      { type: 'task.transition', id, state: next, version: Number(button.dataset.version) },
      button,
      `Task moved to ${next}.`,
      Boolean(button.closest('dialog')),
    )
    return
  }
  if (action === 'team-filter-unit') {
    state.teamFilter = state.teamFilter || { unit: 'month', offset: 0 }
    state.teamFilter.unit = button.dataset.unit || 'month'
    state.teamFilter.offset = 0
    shell()
    return
  }
  if (action === 'team-filter-prev') {
    state.teamFilter = state.teamFilter || { unit: 'month', offset: 0 }
    state.teamFilter.offset -= 1
    shell()
    return
  }
  if (action === 'team-filter-next') {
    state.teamFilter = state.teamFilter || { unit: 'month', offset: 0 }
    state.teamFilter.offset += 1
    shell()
    return
  }
  if (action === 'team-filter-current') {
    state.teamFilter = state.teamFilter || { unit: 'month', offset: 0 }
    state.teamFilter.offset = 0
    shell()
    return
  }
  if (action === 'notification-read') {
    await runWrite({ type: 'notification.read', id }, button, 'Notification marked as read.')
    return
  }
  if (action === 'notification-clear') {
    await runWrite({ type: 'notification.clear', id }, button, 'Message cleared.')
    return
  }
  if (action === 'notification-clear-all') {
    await runWrite({ type: 'notification.clearAll' }, button, 'All messages cleared.')
    return
  }
  if (action === 'export') {
    try {
      const params = new URLSearchParams(Object.entries(state.filters).filter(([, v]) => v))
      const response = await request(`/export?${params}`)
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'adplix-performance.xlsx'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 60000)
      flash('Excel report downloaded.')
    } catch (err) {
      flash(err.message, true)
    }
    return
  }
  if (action === 'push-enable' || action === 'push-disable') await configurePush(action === 'push-enable', button)
  if (action === 'push-test') await sendPushTest(button)
}
async function configurePush(enable, button) {
  if (state.push?.busy || !state.push?.key || !state.push.available) return
  const push = state.push
  const user = state.user?.id,
    csrf = state.csrf
  push.busy = true
  button.disabled = true
  try {
    // enableDevicePush calls requestPermission before its first asynchronous operation.
    const result = enable
      ? await enableDevicePush({
          navigator,
          Notification,
          publicKey: push.key,
          persist: (body) => post('/push-subscription', body),
        })
      : await disableDevicePush({ navigator, persist: (body) => post('/push-subscription', body) })
    if (state.user?.id !== user || state.csrf !== csrf || state.push !== push) return
    push.enabled = result.enabled
    push.message = result.enabled
      ? 'Enabled on this device and saved to your account. Delivery depends on device settings.'
      : result.permission === 'denied'
        ? 'Permission blocked. Allow notifications for this portal in your browser or device settings, then retry.'
        : result.permission === 'default'
          ? 'Permission was not granted. Your inbox still works; tap Enable to try again.'
          : 'Device notifications disabled for your account.'
    syncPushUI()
  } catch (err) {
    if (state.user?.id === user && state.csrf === csrf && state.push === push) {
      push.message = `${err.message || 'Device notifications could not be enabled.'} Your inbox still works.`
      syncPushUI()
    }
  } finally {
    push.busy = false
    if (button.isConnected) button.disabled = false
  }
}
async function sendPushTest(button) {
  if (!state.push?.enabled || state.push.busy) return
  const push = state.push
  const user = state.user?.id,
    csrf = state.csrf
  push.busy = true
  button.disabled = true
  const result = document.querySelector('#push-test-result')
  if (result) result.textContent = 'Sending a test to the push provider…'
  try {
    const response = await post('/push-test', {})
    if (state.user?.id === user && state.csrf === csrf && state.push === push && result?.isConnected)
      result.textContent = pushTestMessage(response)
  } catch (err) {
    if (state.user?.id === user && state.csrf === csrf && state.push === push && result?.isConnected)
      result.textContent = `Test notification failed: ${err.message}. Provider acceptance does not confirm display on your device.`
  } finally {
    push.busy = false
    if (button.isConnected) button.disabled = false
  }
}
async function checkPush() {
  const guidance = devicePushGuidance({ navigator, window })
  if (!guidance.available) {
    state.push = { message: guidance.message, available: false }
    syncPushUI()
    return
  }
  const user = state.user?.id,
    csrf = state.csrf
  let push
  try {
    const config = await json('/push-key')
    if (state.user?.id !== user || state.csrf !== csrf) return
    state.push = {
      key: config.publicKey,
      available: true,
      enabled: false,
      message: config.publicKey
        ? Notification.permission === 'denied'
          ? 'Permission blocked. Allow notifications in your browser or device settings, then retry.'
          : 'Enable to connect this device to your account.'
        : config.message || 'Push is not configured on this server.',
    }
    push = state.push
    if (config.publicKey) {
      const reg = await navigator.serviceWorker.getRegistration('/portal/')
      if (reg) await reg.update().catch(() => {})
      const existing = await reg?.pushManager.getSubscription()
      if (state.user?.id !== user || state.csrf !== csrf || state.push !== push) return
      // A browser subscription alone cannot prove the server still has it persisted.
      if (existing && Notification.permission === 'granted') {
        push.enabled = Boolean(
          config.deviceSubscribed && matchesApplicationServerKey(existing, applicationServerKey(config.publicKey)),
        )
        push.message = push.enabled
          ? 'Enabled on this device and saved to your account. Use Send test notification to check device delivery.'
          : 'This device has a subscription. Tap Enable to confirm it is saved to your account.'
      }
    }
  } catch {
    if (state.user?.id !== user || state.csrf !== csrf || (push && state.push !== push)) return
    state.push = { message: 'Push configuration is currently unavailable. The inbox still works.' }
  }
  syncPushUI()
}
async function handleForm(form, button) {
  const v = values(form),
    kind = form.dataset.form
  if (state.busy || (state.view === 'profile' && state.photoBusy)) return
  if (kind === 'login') {
    state.busy = true
    button.disabled = true
    try {
      const result = await post('/login', { email: v.email, password: v.password })
      if (!form.isConnected) return
      state.user = result.user
      state.csrf = result.csrfToken
      state.error = ''
      if (state.user.mustChangePassword) changePassword()
      else {
        if (!(await load())) return
        state.view = permittedView(location.hash.slice(1) || 'dashboard')
        shell()
        checkPush()
        if (state.view === 'analytics') loadAnalytics()
      }
    } catch (err) {
      if (!err.sessionExpired && form.isConnected) {
        flash(err.message, true)
        button.disabled = false
      }
    } finally {
      state.busy = false
    }
    return
  }
  if (kind === 'register') {
    if (state.user) return
    if (v.password !== v.confirmation) {
      flash('Passwords do not match. Please check both fields.', true)
      form.elements.confirmation.focus()
      return
    }
    state.busy = true
    button.disabled = true
    try {
      const result = await post('/register', {
        name: v.name,
        designation: v.designation,
        email: v.email,
        password: v.password,
      })
      state.error = ''
      registrationConfirmation(result.message)
    } catch (err) {
      flash(err.message, true)
      button.disabled = false
    } finally {
      state.busy = false
    }
    return
  }
  if (kind === 'filters') {
    const period = v.period || 'all'
    const next = { period, employeeId: v.employeeId, clientId: v.clientId, jobFunction: v.jobFunction }
    if (period === 'month') next.month = v.month
    else if (period === 'year') next.year = v.year
    else if (period === 'custom') {
      next.from = v.from
      next.to = v.to
    }
    const filters = Object.fromEntries(Object.entries(next).filter(([, value]) => value))
    if (period === 'month' && !/^\d{4}-\d{2}$/.test(v.month)) {
      flash('Choose a valid reporting month.', true)
      return
    }
    if (period === 'year' && !/^\d{4}$/.test(v.year)) {
      flash('Choose a valid reporting year.', true)
      return
    }
    if (period === 'custom' && (!v.from || !v.to || v.from > v.to)) {
      flash('Enter a valid custom date range.', true)
      return
    }
    await applyAnalyticsFilters(filters, button)
    return
  }
  if (kind === 'password') {
    const user = state.user?.id,
      csrf = state.csrf
    let changed = false
    state.busy = true
    button.disabled = true
    try {
      const result = await post('/password', v)
      if (state.user?.id !== user || state.csrf !== csrf) return
      state.user = result.user
      state.csrf = result.csrfToken
      changed = true
      state.error = ''
      state.message = ''
      state.view = permittedView(location.hash.slice(1) || 'dashboard')
      await refresh('Password changed.')
    } catch (err) {
      if (!err.sessionExpired && changed && state.user?.id === user && form.isConnected) {
        flash('Password changed, but the workspace could not load. Reload this page to try again.', true)
      } else if (!err.sessionExpired && state.user?.id === user && state.csrf === csrf && form.isConnected) {
        const incorrectCurrent = err.status === 400 && err.code === 'CURRENT_PASSWORD_INCORRECT'
        flash(
          incorrectCurrent ? 'Current password is incorrect. Enter the password you used to sign in.' : err.message,
          true,
        )
        if (incorrectCurrent) {
          const current = form.elements.currentPassword
          current.setAttribute('aria-invalid', 'true')
          current.setAttribute('aria-describedby', 'feedback')
          current.focus()
          current.select()
        }
        button.disabled = false
      }
    } finally {
      state.busy = false
    }
    return
  }
  let payload
  if (kind === 'registration-approve') {
    if (
      !admin() ||
      !arr(state.snapshot.registrations).some((r) => String(r.id) === form.dataset.id && r.status === 'Pending')
    )
      return
    payload = {
      type: 'registration.approve',
      id: form.dataset.id,
      employeeId: v.employeeId,
      jobFunctions: new FormData(form).getAll('jobFunctions'),
    }
  }
  if (kind === 'employee')
    payload = {
      type: form.dataset.id ? 'employee.update' : 'employee.create',
      ...v,
      jobFunctions: new FormData(form).getAll('jobFunctions'),
    }
  if (kind === 'admin') {
    if (!admin()) return
    payload = {
      type: 'admin.create',
      name: v.name,
      designation: v.designation,
      employeeId: v.employeeId,
      email: v.email,
      password: v.password,
    }
  }
  if (kind === 'client') payload = { type: form.dataset.id ? 'client.update' : 'client.create', ...v }
  if (kind === 'designation') payload = { type: 'designation.update', id: form.dataset.id, designation: v.designation }
  if (kind === 'event') payload = { type: form.dataset.id ? 'event.update' : 'event.create', ...v }
  if (kind === 'target')
    payload = {
      type: 'client.target.upsert',
      clientId: form.dataset.clientId,
      month: v.month,
      contentType: v.contentType,
      requiredCount: Number(v.requiredCount),
      postedCount: Number(v.postedCount),
    }
  if (kind === 'task') {
    const assignee = arr(state.snapshot.employees).find(
      (e) => e.id === v.assigneeId && e.active && (e.role === 'Employee' || e.role === 'Admin'),
    )
    if (!assignee) {
      flash('Select an active employee or admin.', true)
      return
    }
    if (assignee.role === 'Employee' && !v.jobFunction) {
      flash('Select a job function for this employee.', true)
      return
    }
    payload = { type: 'task.create', ...v, jobFunction: v.jobFunction || '', deadline: kolkataISO(v.deadline) }
  }
  if (kind === 'update') payload = { type: 'update.submit', text: v.text }
  if (kind === 'profile')
    payload = { type: 'profile.update', designation: v.designation, profile: { phone: v.phone, bio: v.bio } }
  if (kind === 'reset') {
    const role = form.dataset.role
    if (
      !admin() ||
      !['Admin', 'Employee'].includes(role) ||
      (role === 'Admin' && String(state.user.id) === form.dataset.id) ||
      !arr(state.snapshot.employees).some((e) => String(e.id) === form.dataset.id && e.role === role)
    )
      return
    payload = { type: `${role.toLowerCase()}.resetPassword`, id: form.dataset.id, password: v.password }
  }
  if (kind === 'deadline') {
    const task = arr(state.snapshot.tasks).find((t) => t.id === form.dataset.id)
    payload = { type: 'task.deadline', id: form.dataset.id, deadline: kolkataISO(v.deadline), version: task.version }
  }
  if (kind === 'reject') {
    const task = arr(state.snapshot.tasks).find((t) => t.id === form.dataset.id)
    payload = {
      type: 'task.transition',
      id: form.dataset.id,
      state: 'In-progress',
      version: task.version,
      reason: v.reason,
    }
  }
  if (kind === 'approve') {
    const task = arr(state.snapshot.tasks).find((t) => t.id === form.dataset.id)
    const rating = Number(v.rating)
    if (!task || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      flash('Rating must be a whole number from 1 to 5.', true)
      return
    }
    payload = {
      type: 'task.transition',
      id: form.dataset.id,
      state: 'Approved',
      rating,
      ratingNote: v.ratingNote || '',
      version: task.version,
    }
  }
  if (kind === 'absence-decision')
    payload = { type: 'absence.decide', id: form.dataset.id, status: form.dataset.status, decisionNote: v.decisionNote }
  if (kind === 'note' || kind === 'broadcast')
    payload = { type: `${kind}.create`, ...v, recipientIds: recipients(form) }
  if (kind === 'absence-leave')
    payload = { type: 'absence.request', kind: 'leave', start: v.start, end: v.end, reason: v.reason }
  if (kind === 'absence-permission') {
    if (v.endTime <= v.startTime) {
      flash('End time must be after start time.', true)
      return
    }
    payload = {
      type: 'absence.request',
      kind: 'permission',
      start: new Date(`${v.date}T${v.startTime}:00+05:30`).toISOString(),
      end: new Date(`${v.date}T${v.endTime}:00+05:30`).toISOString(),
      reason: v.reason,
    }
  }
  if (!payload) return
  if (form.dataset.id) payload.id = form.dataset.id
  await runWrite(
    payload,
    button,
    kind === 'admin' ? 'Admin account created.' : 'Saved successfully.',
    Boolean(form.closest('dialog')),
  )
}
root.addEventListener('submit', (e) => {
  const form = e.target.closest('form[data-form]')
  if (!form) return
  e.preventDefault()
  handleForm(form, e.submitter || form.querySelector('button[type="submit"]')).catch((error) =>
    flash(error.message, true),
  )
})
root.addEventListener('input', (e) => {
  if (e.target.matches('form[data-form="password"] [name="currentPassword"]')) {
    e.target.removeAttribute('aria-invalid')
    e.target.removeAttribute('aria-describedby')
  }
})
root.addEventListener('click', (e) => {
  if (e.target.closest('.skip-link')) {
    e.preventDefault()
    document.querySelector('#main')?.focus()
    return
  }
  const button = e.target.closest('[data-action]')
  if (button) {
    e.preventDefault()
    handleAction(button).catch((error) => flash(error.message, true))
  }
})
root.addEventListener('change', (e) => {
  if (e.target.hasAttribute('data-calendar-filter')) {
    const key = e.target.dataset.calendarFilter
    if (!['scope', 'status', 'clientId', 'assigneeId'].includes(key)) return
    if (key === 'assigneeId' && !admin()) return
    state.calendarFilters[key] = e.target.value
    redrawPlanning(document.querySelector('#calendar-planning'), calendarContent())
    return
  }
  if (e.target.hasAttribute('data-assignment-filter')) {
    state.assignmentMonth = e.target.value
    redrawPlanning(document.querySelector('#assignment-planning'), assignmentContent())
    return
  }
  if (e.target.id === 'profile-photo-input') {
    const file = e.target.files?.[0]
    if (file) stagePhoto(file)
    return
  }
  if (e.target.matches('form[data-form="task"] [name="assigneeId"]')) {
    const form = e.target.form,
      job = form.elements.jobFunction
    const employee = arr(state.snapshot.employees).find(
      (p) => String(p.id) === e.target.value && p.active && (p.role === 'Employee' || p.role === 'Admin'),
    )
    job.replaceChildren(new Option(employee ? 'Choose a job function…' : 'Select an employee first', ''))
    jobFunctions.forEach((j) => job.add(new Option(j, j)))
    job.disabled = !employee
    job.required = employee?.role !== 'Admin'
    form.querySelector('#function-help').textContent = employee
      ? employee.role === 'Admin'
        ? 'Optional for Admin assignees; any work type may be selected.'
        : `Any work type is available for ${employee.name}, regardless of designation.`
      : 'Choose an assignee to show the full work list.'
  }
})
root.addEventListener('keydown', (e) => {
  const day = e.target.closest('[data-action="calendar-day"]')
  const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
  if (day && offsets[e.key]) {
    e.preventDefault()
    const date = new Date(`${day.dataset.id}T00:00:00Z`)
    date.setUTCDate(date.getUTCDate() + offsets[e.key])
    state.calendarDate = date.toISOString().slice(0, 10)
    state.calendarMonth = state.calendarDate.slice(0, 7)
    state.calendarSummary = ''
    redrawPlanning(document.querySelector('#calendar-planning'), calendarContent(), {
      action: 'calendar-day',
      id: state.calendarDate,
    })
    return
  }
  if (!state.drawer) return
  if (e.key === 'Escape') {
    e.preventDefault()
    setDrawer(false)
    return
  }
  if (e.key !== 'Tab') return
  const items = [...document.querySelectorAll('#sidebar a, #sidebar button')].filter(
    (el) => !el.disabled && el.getClientRects().length,
  )
  if (!items.length) return
  const first = items[0],
    last = items[items.length - 1]
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault()
    first.focus()
  }
})
root.addEventListener(
  'close',
  (e) => {
    if (e.target.id === 'modal') restoreModalFocus()
  },
  true,
)
window.addEventListener('hashchange', () => {
  if (!state.user || state.user.mustChangePassword || !state.snapshot) return
  glimpses.close()
  const view = permittedView(location.hash.slice(1) || 'dashboard')
  if (state.drawer) setDrawer(false, false)
  clearPendingPhoto()
  state.analyticsSequence++
  state.view = view
  state.message = ''
  state.error = ''
  shell()
  document.querySelector('#main')?.focus({ preventScroll: true })
  if (view === 'analytics') loadAnalytics()
  if (view === 'notifications' && !state.push) checkPush()
})
async function start() {
  let sessionUser, sessionCsrf
  try {
    const session = await json('/session')
    if (state.user || state.csrf) return
    state.user = session.user
    state.csrf = session.csrfToken
    sessionUser = state.user?.id
    sessionCsrf = state.csrf
    if (state.user.mustChangePassword) {
      changePassword()
      return
    }
    if (!(await load())) return
    state.view = permittedView(location.hash.slice(1) || 'dashboard')
    shell()
    checkPush()
    if (state.view === 'analytics') loadAnalytics()
  } catch (err) {
    if (
      err.sessionExpired ||
      (sessionCsrf ? state.user?.id !== sessionUser || state.csrf !== sessionCsrf : state.user || state.csrf)
    )
      return
    state.error = err.status === 401 ? '' : err.message
    login()
  }
}
start()
setInterval(pollSnapshot, 15_000)
setInterval(syncTodayAttendance, 15_000)
window.addEventListener('focus', pollSnapshot)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollSnapshot()
})
if ('serviceWorker' in navigator)
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'portal-inbox-update') pollSnapshot()
  })
window.addEventListener('resize', () => {
  if (!state.user) return
  if (!matchMedia('(max-width: 900px)').matches && state.drawer) setDrawer(false)
  const sidebar = document.querySelector('#sidebar')
  if (sidebar) sidebar.inert = matchMedia('(max-width: 900px)').matches && !state.drawer
})
