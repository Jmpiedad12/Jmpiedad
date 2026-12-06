import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { sendSignupOtp, verifySignupOtp } from './api/auth/supabase-auth.ts'
import { notifyAdminsOfNewReservation, sendEmailNotification } from './api/notifications/email.ts'
import { latestBookingDate, manilaToday } from './shared/booking-window.ts'
import { parsePaymentDetails, parsePaymentImage } from './shared/payment-details.ts'

const PORT = Number(process.env.AUTH_PORT || 4174)
const SESSION_DURATION = 8 * 60 * 60 * 1000
const ADMIN_LIMIT = 5
const DATA_DIRECTORY = path.join(process.cwd(), '.redcourt-data')
const DATABASE_PATH = path.join(DATA_DIRECTORY, 'redcourt.sqlite')
const HOURLY_RATES = { Pickleball: 400, Badminton: 350, 'Sepak Takraw': 400 }
const RACKET_RENTAL_PER_DAY = 100
const SHUTTLECOCK_PRICE = 140
const COURT_SPORTS = {
  1: ['Pickleball', 'Badminton', 'Sepak Takraw'],
  2: ['Pickleball', 'Badminton', 'Sepak Takraw'],
  3: ['Pickleball', 'Badminton', 'Sepak Takraw'],
  4: ['Badminton'],
  5: ['Badminton'],
  6: ['Badminton'],
  7: ['Badminton'],
  8: ['Badminton'],
  9: ['Badminton'],
}
const BOOKING_TIMES = new Set(Array.from({ length: 31 }, (_, index) => {
  const minutes = 8 * 60 + index * 30
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}))
const sessions = new Map()
const authAttempts = new Map()
const otpAttempts = new Map()

mkdirSync(DATA_DIRECTORY, { recursive: true })
const database = new DatabaseSync(DATABASE_PATH)
database.exec('CREATE TABLE IF NOT EXISTS app_data (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
const readStoredValue = database.prepare('SELECT value FROM app_data WHERE key = ?')
const writeStoredValue = database.prepare('INSERT INTO app_data (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
const initializeStoredValue = (key, legacyFile) => {
  if (readStoredValue.get(key)) return
  const value = existsSync(legacyFile) ? readFileSync(legacyFile, 'utf8') : '[]'
  JSON.parse(value)
  writeStoredValue.run(key, value)
}

initializeStoredValue('accounts', path.join(DATA_DIRECTORY, 'accounts.json'))
initializeStoredValue('bookings', path.join(DATA_DIRECTORY, 'bookings.json'))
initializeStoredValue('blocks', path.join(DATA_DIRECTORY, 'blocks.json'))

const readAccounts = () => JSON.parse(readStoredValue.get('accounts').value)
const readBlocks = () => JSON.parse(readStoredValue.get('blocks').value)
const readPaymentQr = () => {
  const stored = readStoredValue.get('payment_qr')
  if (!stored) return '/payment-qr.png'
  const qrImage = JSON.parse(stored.value)
  if (qrImage !== null && typeof qrImage !== 'string') throw new Error('The saved payment QR code is invalid.')
  return qrImage
}
const saveAccounts = (accounts) => writeStoredValue.run('accounts', JSON.stringify(accounts))
const saveBookings = (bookings) => writeStoredValue.run('bookings', JSON.stringify(bookings))
const saveBlocks = (blocks) => writeStoredValue.run('blocks', JSON.stringify(blocks))
const savePaymentQr = (qrImage) => writeStoredValue.run('payment_qr', JSON.stringify(qrImage))
const withoutPaymentProof = (booking) => {
  const result = { ...booking }
  delete result.paymentProof
  return result
}

const readBookings = () => {
  const bookings = JSON.parse(readStoredValue.get('bookings').value)
  const now = Date.now()
  let changed = false
  for (const booking of bookings) {
    if (!Array.isArray(booking.statusHistory)) {
      booking.statusHistory = [{
        status: booking.status,
        at: booking.createdAt || `${booking.date}T00:00:00.000Z`,
        message: 'Reservation status recorded',
      }]
      changed = true
    }

    if (booking.status !== 'confirmed') continue
    const lastMinute = bookingSlots(booking).reduce((latest, slot) => (
      Math.max(latest, slotEndMinutes(slot.time, slot.durationMinutes))
    ), 0)
    if (!lastMinute) continue
    const endTime = Date.parse(`${booking.date}T00:00:00+08:00`) + lastMinute * 60_000
    if (!Number.isFinite(endTime) || endTime > now) continue
    booking.status = 'completed'
    booking.statusUpdatedAt = new Date(now).toISOString()
    booking.statusHistory.push({
      status: 'completed',
      at: booking.statusUpdatedAt,
      message: 'Reservation completed after the scheduled court time.',
    })
    changed = true
  }
  if (changed) saveBookings(bookings)
  return bookings
}

const bookingSlots = (booking) => booking.slots ?? (
  booking.courtId == null
    ? []
    : (booking.times ?? (booking.time ? [booking.time] : [])).map((time) => ({ courtId: booking.courtId, time }))
)

const reservationOccupiesSlot = (status) => ['pending', 'confirmed'].includes(status)
const slotStartMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
const slotDurationMinutes = (slot) => slot.durationMinutes ?? 60
const slotEndMinutes = (time, durationMinutes = 60) => slotStartMinutes(time) + durationMinutes
const formatBookingTimeRange = (time, durationMinutes = 60) => {
  const format = (minutes) => {
    const hour = Math.floor(minutes / 60) % 24
    const minute = minutes % 60
    return {
      clock: `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''}`,
      period: hour < 12 ? 'AM' : 'PM',
    }
  }
  const start = format(slotStartMinutes(time))
  const end = format(slotEndMinutes(time, durationMinutes))
  return `${start.period === end.period ? start.clock : `${start.clock} ${start.period}`}–${end.clock} ${end.period}`
}
const slotsOverlap = (left, right) => (
  left.courtId === right.courtId &&
  slotStartMinutes(left.time) < slotEndMinutes(right.time, slotDurationMinutes(right)) &&
  slotStartMinutes(right.time) < slotEndMinutes(left.time, slotDurationMinutes(left))
)
const hasOverlappingSlots = (slots) => slots.some((slot, index) => (
  slots.slice(index + 1).some((other) => slotsOverlap(slot, other))
))

const validBookingSlots = (slots, sport, allowEmpty = false) => (
  Array.isArray(slots) && slots.length <= 36 && (allowEmpty || slots.length > 0) &&
  slots.every((slot) => (
    Number.isInteger(slot?.courtId) && COURT_SPORTS[slot.courtId]?.includes(sport) &&
    BOOKING_TIMES.has(slot.time) &&
    (slot.durationMinutes === undefined || (
      Number.isInteger(slot.durationMinutes) && slot.durationMinutes >= 60 &&
      slot.durationMinutes % 30 === 0 && slotEndMinutes(slot.time, slot.durationMinutes) <= 24 * 60
    ))
  )) && new Set(slots.map((slot) => `${slot.courtId}:${slot.time}`)).size === slots.length &&
  !hasOverlappingSlots(slots)
)

const hasBookingConflict = (bookings, date, slots, ignoreId = null) => bookings.some((booking) => (
  booking.id !== ignoreId && booking.date === date && reservationOccupiesSlot(booking.status) &&
  bookingSlots(booking).some((existingSlot) => slots.some((slot) => slotsOverlap(slot, existingSlot)))
)) || readBlocks().some((block) => block.date === date && block.slots.some((blockedSlot) => (
  slots.some((slot) => slotsOverlap(slot, blockedSlot))
)))

const validScheduleSlots = (slots) => (
  Array.isArray(slots) && slots.length > 0 && slots.length <= 36 &&
  slots.every((slot) => Number.isInteger(slot?.courtId) && COURT_SPORTS[slot.courtId] && BOOKING_TIMES.has(slot.time) && slot.durationMinutes === undefined && slotEndMinutes(slot.time) <= 24 * 60) &&
  new Set(slots.map((slot) => `${slot.courtId}:${slot.time}`)).size === slots.length &&
  !hasOverlappingSlots(slots)
)

const validBookingDate = (date) => (
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) &&
  new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date
)

const isFutureBooking = (date, slots) => (
  date >= manilaToday() &&
  slots.every((slot) => Date.parse(`${date}T${slot.time}:00+08:00`) > Date.now())
)

const hashPassword = (password, salt = randomBytes(16).toString('hex')) => ({
  salt,
  hash: scryptSync(password, salt, 64).toString('hex'),
})

const publicAccount = (account) => ({
  username: account.username,
  role: account.role,
  name: account.name || '',
  birthdate: account.birthdate || '',
  phone: account.phone || (account.contact && !account.contact.includes('@') ? account.contact : ''),
  email: account.email || (account.contact?.includes('@') ? account.contact : ''),
})

const bootstrapAdmin = () => {
  const username = process.env.ADMIN_USERNAME?.trim()
  const password = process.env.ADMIN_PASSWORD
  if (!username && !password) return
  if (!username || !password || password.length < 12) {
    throw new Error('Set both ADMIN_USERNAME and ADMIN_PASSWORD (at least 12 characters).')
  }

  const normalizedUsername = username.toLowerCase()
  const accounts = readAccounts()
  const existing = accounts.find((account) => account.username.toLowerCase() === normalizedUsername)
  const adminCount = accounts.filter((account) => account.role === 'admin').length
  if ((!existing || existing.role !== 'admin') && adminCount >= ADMIN_LIMIT) {
    throw new Error(`No more than ${ADMIN_LIMIT} admin accounts are allowed.`)
  }
  const credentials = hashPassword(password)
  if (existing) {
    Object.assign(existing, credentials, { username, role: 'admin' })
  } else {
    accounts.push({ username, role: 'admin', ...credentials, contact: null })
  }
  saveAccounts(accounts)
}

const bootstrapPlayer = () => {
  const username = process.env.PLAYER_USERNAME?.trim()
  const password = process.env.PLAYER_PASSWORD
  if (!username && !password) return
  if (!username || !password || password.length < 10) {
    throw new Error('Set both PLAYER_USERNAME and PLAYER_PASSWORD (at least 10 characters).')
  }

  const normalizedUsername = username.toLowerCase()
  const accounts = readAccounts()
  const existing = accounts.find((account) => (
    account.username.toLowerCase() === normalizedUsername && account.role === 'player'
  ))
  const credentials = hashPassword(password)
  if (existing) {
    Object.assign(existing, credentials, { username, role: 'player' })
  } else {
    accounts.push({ username, role: 'player', ...credentials, contact: null })
  }
  saveAccounts(accounts)
}

bootstrapAdmin()
bootstrapPlayer()

const sendJson = (response, status, body, headers = {}) => {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  response.end(JSON.stringify(body))
}

const readBody = (request) => new Promise((resolve, reject) => {
  let body = ''
  let tooLarge = false
  request.on('data', (chunk) => {
    if (tooLarge) return
    body += chunk
    if (body.length > 3 * 1024 * 1024) {
      tooLarge = true
      reject(Object.assign(new Error('Request is too large.'), { status: 413 }))
    }
  })
  request.on('end', () => {
    if (tooLarge) return
    try {
      resolve(JSON.parse(body || '{}'))
    } catch {
      reject(new Error('Invalid request.'))
    }
  })
  request.on('error', reject)
})

const requestIp = (request) => request.socket.remoteAddress || 'unknown'

const allowAttempt = (store, key, maxAttempts, interval) => {
  const now = Date.now()
  const attempts = (store.get(key) || []).filter((time) => now - time < interval)
  if (attempts.length >= maxAttempts) return false
  attempts.push(now)
  store.set(key, attempts)
  return true
}

const passwordResetChallengeKey = (email) => (
  `password-reset-${createHash('sha256').update(email).digest('hex')}`
)
const hashResetValue = (value) => createHash('sha256').update(value).digest('hex')
const matchesResetValue = (value, expectedHash) => {
  if (!/^[\da-f]{64}$/i.test(expectedHash)) return false
  const actual = Buffer.from(hashResetValue(value), 'hex')
  const expected = Buffer.from(expectedHash, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
const readPasswordResetChallenge = (email) => {
  const stored = readStoredValue.get(passwordResetChallengeKey(email))
  if (!stored) return null
  const challenge = JSON.parse(stored.value)
  return challenge && typeof challenge === 'object' ? challenge : null
}
const savePasswordResetChallenge = (email, challenge) => (
  writeStoredValue.run(passwordResetChallengeKey(email), JSON.stringify(challenge))
)
const deletePasswordResetChallenge = (email) => (
  database.prepare('DELETE FROM app_data WHERE key = ?').run(passwordResetChallengeKey(email))
)

const normalizeContact = (value) => value.trim().toLowerCase()
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
const isPhone = (value) => /^\+?[\d\s()-]{7,20}$/.test(value)

const deliverSms = async (contact, message) => {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
    throw new Error('SMS delivery is not configured on the server.')
  }
  const credentials = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64')
  const body = new URLSearchParams({
    To: contact.replace(/[\s()-]/g, ''),
    From: TWILIO_FROM_NUMBER,
    Body: message,
  })
  const result = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  if (!result.ok) throw new Error('The SMS provider could not send the message.')
}

const notifyBookingStatus = async (booking, account) => {
  const approved = booking.status === 'confirmed'
  const statusText = approved ? 'approved' : 'rejected'
  const day = new Intl.DateTimeFormat('en-PH', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${booking.date}T00:00:00Z`))
  const courtTimes = bookingSlots(booking).map((slot) => `Court ${slot.courtId} ${formatBookingTimeRange(slot.time, slot.durationMinutes)}`).join(', ')
  const fullName = account.name?.trim() || account.username
  const phone = account.phone || (isPhone(account.contact || '') ? account.contact : '')
  const email = account.email || (account.contact?.includes('@') ? account.contact : '')
  const addOns = [
    (booking.racketRentalQuantity ?? (booking.racketRental ? 1 : 0)) > 0
      ? `Rental rackets: ${booking.racketRentalQuantity ?? 1}`
      : null,
    booking.shuttlecockQuantity > 0 ? `Shuttlecocks: ${booking.shuttlecockQuantity}` : null,
  ].filter(Boolean).join(', ') || 'None'
  const details = [
    `Full name: ${fullName}`,
    `Phone: ${phone || 'Not provided'}`,
    `Email: ${email || 'Not provided'}`,
    `Date: ${day}`,
    `Court and time: ${courtTimes || 'No court booking'}`,
    `Add-ons: ${addOns}`,
  ].join('\n')
  const message = approved
    ? `Hi ${fullName}, your Red Court reservation was approved.\n\nReservation details:\n${details}`
    : `Hi ${fullName}, your Red Court reservation for ${day}${courtTimes ? ` (${courtTimes})` : ''} was rejected. Any payment will be handled according to the refund policy.`

  if (email) {
    try {
      await sendEmailNotification(email, `Red Court reservation ${statusText}`, message)
    } catch (error) {
      console.error(`Reservation email notification failed for booking ${booking.id}:`, error)
    }
  }
  if (phone && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER) {
    try {
      await deliverSms(phone, message)
    } catch (error) {
      console.error(`Reservation SMS notification failed for booking ${booking.id}:`, error)
    }
  }
}

const readSession = (request) => {
  const cookie = request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith('redcourt_session='))
  const token = cookie?.slice('redcourt_session='.length)
  const session = token ? sessions.get(token) : null
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token)
    return null
  }
  return {
    token,
    account: readAccounts().find((account) => (
      account.username === session.username && account.role === session.role
    )),
  }
}

const startSession = (response, account) => {
  const token = randomBytes(32).toString('hex')
  sessions.set(token, { username: account.username, role: account.role, expiresAt: Date.now() + SESSION_DURATION })
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  response.setHeader('Set-Cookie', `redcourt_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DURATION / 1000}${secure}`)
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost')
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  const route = `${request.method} ${pathname}`

  try {
    if (route === 'GET /api/payment-qr') {
      return sendJson(response, 200, { qrImage: readPaymentQr() })
    }

    if (route === 'PUT /api/admin/payment-qr') {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
      const body = await readBody(request)
      const qrImage = body.qrImage === null ? null : parsePaymentImage(body.qrImage, 'payment QR code')
      savePaymentQr(qrImage)
      return sendJson(response, 200, { qrImage })
    }

    if (route === 'GET /api/blocks') {
      const session = readSession(request)
      if (!session?.account) return sendJson(response, 401, { error: 'Sign in to view the court schedule.' })
      return sendJson(response, 200, { blocks: readBlocks() })
    }

    const paymentProofAction = request.method === 'GET'
      ? pathname.match(/^\/api\/bookings\/([^/]+)\/payment-proof$/)
      : null
    if (paymentProofAction) {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
      const bookingId = decodeURIComponent(paymentProofAction[1])
      const booking = readBookings().find((item) => item.id === bookingId)
      if (!booking) return sendJson(response, 404, { error: 'Reservation not found.' })
      const proofMatch = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(booking.paymentProof || '')
      if (!proofMatch) return sendJson(response, 404, { error: 'Payment screenshot not found.' })
      response.writeHead(200, {
        'Content-Type': `image/${proofMatch[1]}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
      })
      response.end(Buffer.from(proofMatch[2], 'base64'))
      return
    }

    if (route === 'POST /api/admin/blocks') {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
      const body = await readBody(request)
      const date = String(body.date || '')
      const slots = Array.isArray(body.slots) ? body.slots : []
      const reason = String(body.reason || '').trim()
      if (!validBookingDate(date) || !validScheduleSlots(slots) || reason.length < 3 || reason.length > 120) {
        return sendJson(response, 400, { error: 'Enter a valid date, at least one court time, and a reason of 3-120 characters.' })
      }

      const bookings = readBookings()
      if (bookings.some((booking) => booking.date === date && reservationOccupiesSlot(booking.status) &&
        bookingSlots(booking).some((existing) => slots.some((slot) => slotsOverlap(slot, existing))))) {
        return sendJson(response, 409, { error: 'A selected court time already has a reservation.' })
      }
      if (hasBookingConflict([], date, slots)) {
        return sendJson(response, 409, { error: 'A selected court time is already blocked.' })
      }

      const block = {
        id: randomBytes(12).toString('hex'),
        date,
        slots,
        reason,
        createdAt: new Date().toISOString(),
        createdBy: session.account.username,
      }
      const blocks = readBlocks()
      blocks.push(block)
      saveBlocks(blocks)
      return sendJson(response, 201, { block })
    }

    const blockAction = request.method === 'DELETE'
      ? pathname.match(/^\/api\/admin\/blocks\/([^/]+)$/)
      : null
    if (blockAction) {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
      const blockId = decodeURIComponent(blockAction[1])
      const blocks = readBlocks()
      const index = blocks.findIndex((block) => block.id === blockId)
      if (index === -1) return sendJson(response, 404, { error: 'Schedule block not found.' })
      blocks.splice(index, 1)
      saveBlocks(blocks)
      return sendJson(response, 200, { ok: true })
    }

    if (route === 'GET /api/bookings') {
      const session = readSession(request)
      if (!session?.account) return sendJson(response, 401, { error: 'Sign in to view reservations.' })
      const bookings = readBookings()
      const accounts = session.account.role === 'admin' ? readAccounts() : []
      const playerNames = new Map(accounts.map((account) => [
        account.username.toLowerCase(),
        account.name?.trim() || account.username,
      ]))
      return sendJson(response, 200, {
        bookings: session.account.role === 'admin'
          ? bookings.map((booking) => {
              const bookingDetails = withoutPaymentProof(booking)
              return {
                ...bookingDetails,
                playerName: playerNames.get(booking.user.toLowerCase()) || booking.user,
              }
            })
          : bookings.map((booking) => {
              const bookingDetails = withoutPaymentProof(booking)
              if (booking.user === session.account.username) return bookingDetails
              const publicBooking = { ...bookingDetails, user: '' }
              delete publicBooking.paymentBank
              delete publicBooking.paymentReference
              delete publicBooking.paymentProof
              return publicBooking
            }),
      })
    }

    if (route === 'POST /api/bookings') {
      const session = readSession(request)
      if (!session?.account) return sendJson(response, 401, { error: 'Your session expired. Please sign in again as a player.' })
      if (session.account.role !== 'player') return sendJson(response, 403, { error: 'A player account is required to reserve court times.' })
      const account = session.account
      if (![account.name, account.birthdate, account.phone || account.contact, account.email].every((value) => value?.trim())) {
        return sendJson(response, 400, { error: 'Complete your personal information before booking a court.' })
      }

      const body = await readBody(request)
      const paymentDetails = parsePaymentDetails(body.paymentBank, body.paymentReference, body.paymentProof)
      const date = String(body.date || '')
      const sport = String(body.sport || '')
      const slots = Array.isArray(body.slots) ? body.slots : []
      const racketRentalQuantity = Number(body.racketRentalQuantity ?? (body.racketRental === true ? 1 : 0))
      const shuttlecockQuantity = Number(body.shuttlecockQuantity || 0)
      const equipmentOnly = slots.length === 0 && (racketRentalQuantity > 0 || shuttlecockQuantity > 0)
      if (!validBookingDate(date) || !Object.hasOwn(HOURLY_RATES, sport) || !validBookingSlots(slots, sport, true)) {
        return sendJson(response, 400, { error: 'Reservation date, sport, or time slots are invalid.' })
      }
      if (date > latestBookingDate()) {
        return sendJson(response, 400, { error: 'Reservations can only be made up to two months in advance.' })
      }
      if (!isFutureBooking(date, slots)) {
        return sendJson(response, 400, { error: 'Choose a future date and time for your reservation.' })
      }
      if (!Number.isInteger(shuttlecockQuantity) || shuttlecockQuantity < 0 || shuttlecockQuantity > 100) {
        return sendJson(response, 400, { error: 'Shuttlecock quantity must be between 0 and 100.' })
      }
      if (!Number.isInteger(racketRentalQuantity) || racketRentalQuantity < 0 || racketRentalQuantity > 100) {
        return sendJson(response, 400, { error: 'Racket rental quantity must be between 0 and 100.' })
      }
      if ((racketRentalQuantity > 0 || shuttlecockQuantity > 0) && sport !== 'Badminton') {
        return sendJson(response, 400, { error: 'Racket rental and shuttlecocks are only available for Badminton.' })
      }
      if (slots.length === 0 && !equipmentOnly) {
        return sendJson(response, 400, { error: 'Select a court time or a badminton add-on.' })
      }

      const accounts = readAccounts()
      const bookings = readBookings()
      if (hasBookingConflict(bookings, date, slots)) {
        return sendJson(response, 409, { error: 'One or more selected court times were just reserved. Refresh availability and choose another slot.' })
      }

      const courtHours = slots.reduce((total, slot) => total + slotDurationMinutes(slot) / 60, 0)
      const courtTotal = HOURLY_RATES[sport] * courtHours
      const equipmentTotal = racketRentalQuantity * RACKET_RENTAL_PER_DAY
        + shuttlecockQuantity * SHUTTLECOCK_PRICE
      const totalPrice = courtTotal + equipmentTotal
      const booking = {
        id: randomBytes(12).toString('hex'),
        user: account.username,
        date,
        slots,
        sport,
        totalPrice,
        deposit: courtTotal / 2 + equipmentTotal,
        racketRental: racketRentalQuantity > 0,
        racketRentalQuantity,
        shuttlecockQuantity,
        ...paymentDetails,
        status: 'pending',
        createdAt: new Date().toISOString(),
        statusUpdatedAt: new Date().toISOString(),
        statusHistory: [{
          status: 'pending',
          at: new Date().toISOString(),
          message: 'Reservation request submitted and awaiting administrator review.',
        }],
        refundIssued: false,
      }
      bookings.unshift(booking)
      saveBookings(bookings)
      await notifyAdminsOfNewReservation(booking, account, accounts)
      return sendJson(response, 201, { booking: withoutPaymentProof(booking) })
    }

    if (route === 'POST /api/bookings/import-legacy') {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
      const body = await readBody(request)
      const legacyBookings = Array.isArray(body.bookings) ? body.bookings.slice(0, 1000) : []
      const accounts = readAccounts().filter((account) => account.role === 'player')
      const bookings = readBookings()
      const existingIds = new Set(bookings.map((booking) => booking.id))
      let imported = 0
      let skippedConflicts = 0

      for (const legacy of legacyBookings) {
        if (!legacy || typeof legacy !== 'object' || typeof legacy.id !== 'string' || existingIds.has(legacy.id)) continue
        const account = accounts.find((item) => item.username.toLowerCase() === String(legacy.user || '').toLowerCase())
        const date = String(legacy.date || '')
        const sport = String(legacy.sport || '')
        const slots = bookingSlots(legacy)
        const racketRentalQuantity = Number(legacy.racketRentalQuantity ?? (legacy.racketRental === true ? 1 : 0))
        const shuttlecockQuantity = Number(legacy.shuttlecockQuantity || 0)
        const status = ['pending', 'confirmed', 'cancelled', 'rejected', 'completed'].includes(legacy.status) ? legacy.status : null
        if (!account || !validBookingDate(date) || !Object.hasOwn(HOURLY_RATES, sport) || !status ||
          !validBookingSlots(slots, sport, true) || !Number.isInteger(racketRentalQuantity) || racketRentalQuantity < 0 || racketRentalQuantity > 100 ||
          !Number.isInteger(shuttlecockQuantity) || shuttlecockQuantity < 0 || shuttlecockQuantity > 100 ||
          (slots.length === 0 && racketRentalQuantity === 0 && shuttlecockQuantity === 0)) continue
        if (reservationOccupiesSlot(status) && hasBookingConflict(bookings, date, slots)) {
          skippedConflicts += 1
          continue
        }
        bookings.push({
          id: legacy.id,
          user: account.username,
          date,
          slots,
          sport,
          deposit: Number.isFinite(Number(legacy.deposit)) ? Number(legacy.deposit) : 0,
          totalPrice: Number.isFinite(Number(legacy.totalPrice)) ? Number(legacy.totalPrice) : undefined,
          racketRental: racketRentalQuantity > 0,
          racketRentalQuantity,
          shuttlecockQuantity,
          status,
          createdAt: legacy.createdAt || new Date().toISOString(),
          statusUpdatedAt: legacy.statusUpdatedAt || new Date().toISOString(),
          statusHistory: Array.isArray(legacy.statusHistory) ? legacy.statusHistory : [{
            status,
            at: legacy.createdAt || new Date().toISOString(),
            message: 'Reservation status recorded',
          }],
          refundIssued: legacy.refundIssued === true,
        })
        existingIds.add(legacy.id)
        imported += 1
      }

      if (imported > 0) saveBookings(bookings)
      return sendJson(response, 200, { imported, skippedConflicts })
    }

    const bookingAction = request.method === 'POST'
      ? pathname.match(/^\/api\/bookings\/([^/]+)\/(confirm|reject|cancel)$/)
      : null
    if (bookingAction) {
      const session = readSession(request)
      if (!session?.account) return sendJson(response, 401, { error: 'Sign in to update a reservation.' })
      const bookingId = decodeURIComponent(bookingAction[1])
      const action = bookingAction[2]
      const bookings = readBookings()
      const index = bookings.findIndex((booking) => booking.id === bookingId)
      if (index === -1) return sendJson(response, 404, { error: 'Reservation not found.' })
      const booking = bookings[index]
      let notifyPlayer = false

      if (action === 'cancel') {
        if (session.account.role !== 'player' || booking.user !== session.account.username) {
          return sendJson(response, 403, { error: 'You can only cancel your own reservation.' })
        }
        if (!['pending', 'confirmed'].includes(booking.status)) {
          return sendJson(response, 409, { error: 'This reservation can no longer be cancelled.' })
        }
        booking.status = 'cancelled'
        booking.refundIssued = false
        booking.statusUpdatedAt = new Date().toISOString()
        booking.statusHistory.push({
          status: 'cancelled',
          at: booking.statusUpdatedAt,
          message: 'Reservation cancelled by the player.',
        })
      } else {
        if (session.account.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
        if (action === 'confirm' && booking.status !== 'pending') {
          return sendJson(response, 409, { error: 'Only pending reservations can be confirmed.' })
        }
        if (action === 'reject' && !['pending', 'confirmed'].includes(booking.status)) {
          return sendJson(response, 409, { error: 'This reservation can no longer be rejected.' })
        }
        booking.status = action === 'confirm' ? 'confirmed' : 'rejected'
        booking.refundIssued = action === 'reject'
        booking.statusUpdatedAt = new Date().toISOString()
        booking.statusHistory.push({
          status: booking.status,
          at: booking.statusUpdatedAt,
          message: action === 'confirm'
            ? 'Reservation approved by the administrator.'
            : 'Reservation rejected by the administrator.',
        })
        notifyPlayer = true
      }

      saveBookings(bookings)
      if (notifyPlayer) {
        const account = readAccounts().find((item) => item.username.toLowerCase() === booking.user.toLowerCase())
        if (account) await notifyBookingStatus(booking, account)
      }
      return sendJson(response, 200, { booking: withoutPaymentProof(booking) })
    }

    if (route === 'GET /api/auth/session') {
      const session = readSession(request)
      if (!session?.account) return sendJson(response, 401, { error: 'Not signed in.' })
      return sendJson(response, 200, { user: publicAccount(session.account) })
    }

    if (route === 'PUT /api/account/profile') {
      const session = readSession(request)
      if (!session?.account) return sendJson(response, 401, { error: 'Sign in to manage your account.' })

      const body = await readBody(request)
      const name = String(body.name || '').trim()
      const birthdate = String(body.birthdate || '').trim()
      const phone = normalizeContact(String(body.phone || ''))
      const email = normalizeContact(String(body.email || ''))
      const today = new Date().toISOString().slice(0, 10)
      if (name.length < 2 || name.length > 100) {
        return sendJson(response, 400, { error: 'Name must be between 2 and 100 characters.' })
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(birthdate) || Number.isNaN(Date.parse(`${birthdate}T00:00:00Z`)) || birthdate > today) {
        return sendJson(response, 400, { error: 'Enter a valid birthdate that is not in the future.' })
      }
      if (!isPhone(phone)) return sendJson(response, 400, { error: 'Enter a valid contact number.' })
      if (!isEmail(email)) return sendJson(response, 400, { error: 'Enter a valid email address.' })

      const accounts = readAccounts()
      const accountIndex = accounts.findIndex((account) => (
        account.username === session.account.username && account.role === session.account.role
      ))
      if (accountIndex === -1) return sendJson(response, 401, { error: 'Account not found.' })
      const duplicateContact = accounts.some((account, index) => (
        index !== accountIndex && (account.phone === phone || account.email === email || account.contact === phone || account.contact === email)
      ))
      if (duplicateContact) return sendJson(response, 409, { error: 'That phone number or email is already in use.' })

      Object.assign(accounts[accountIndex], { name, birthdate, phone, email })
      saveAccounts(accounts)
      return sendJson(response, 200, { user: publicAccount(accounts[accountIndex]) })
    }

    if (route === 'POST /api/auth/password-reset/request') {
      const body = await readBody(request)
      const email = normalizeContact(String(body.email || ''))
      if (!isEmail(email)) return sendJson(response, 400, { error: 'Enter a valid email address.' })
      const rateKey = `${requestIp(request)}:password-reset-request:${email}`
      if (!allowAttempt(otpAttempts, rateKey, 3, 60 * 60 * 1000)) {
        return sendJson(response, 429, { error: 'Too many reset code requests. Try again later.' })
      }

      const account = readAccounts().find((item) => (
        ['player', 'admin'].includes(item.role) &&
        normalizeContact(item.email || (item.contact?.includes('@') ? item.contact : '')) === email
      ))
      if (account) {
        const code = String(randomInt(100000, 1_000_000))
        savePasswordResetChallenge(email, {
          codeHash: hashResetValue(code),
          expiresAt: Date.now() + 10 * 60 * 1000,
          attempts: 0,
        })
        await sendEmailNotification(
          email,
          'Your Red Court password reset code',
          `Your six-digit Red Court password reset code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`,
        )
      }
      return sendJson(response, 200, { message: 'If an account exists for this email, a reset code has been sent.' })
    }

    if (route === 'POST /api/auth/password-reset/verify') {
      const body = await readBody(request)
      const email = normalizeContact(String(body.email || ''))
      const code = String(body.code || '')
      if (!isEmail(email) || !/^\d{6}$/.test(code)) {
        return sendJson(response, 400, { error: 'Enter a valid email address and six-digit code.' })
      }
      const rateKey = `${requestIp(request)}:password-reset-verify:${email}`
      if (!allowAttempt(otpAttempts, rateKey, 10, 15 * 60 * 1000)) {
        return sendJson(response, 429, { error: 'Too many code attempts. Request a new reset code later.' })
      }

      const challenge = readPasswordResetChallenge(email)
      if (!challenge || challenge.expiresAt <= Date.now() || challenge.resetTokenHash) {
        deletePasswordResetChallenge(email)
        return sendJson(response, 400, { error: 'The reset code is invalid or expired. Request a new code.' })
      }
      if (challenge.attempts >= 5) {
        deletePasswordResetChallenge(email)
        return sendJson(response, 429, { error: 'Too many incorrect codes. Request a new reset code.' })
      }
      if (!matchesResetValue(code, challenge.codeHash)) {
        challenge.attempts += 1
        if (challenge.attempts >= 5) deletePasswordResetChallenge(email)
        else savePasswordResetChallenge(email, challenge)
        return sendJson(response, 400, { error: 'The reset code is incorrect or expired.' })
      }

      const resetToken = randomBytes(32).toString('hex')
      challenge.codeHash = ''
      challenge.resetTokenHash = hashResetValue(resetToken)
      challenge.resetTokenExpiresAt = Date.now() + 10 * 60 * 1000
      challenge.expiresAt = challenge.resetTokenExpiresAt
      savePasswordResetChallenge(email, challenge)
      return sendJson(response, 200, { resetToken })
    }

    if (route === 'POST /api/auth/password-reset/complete') {
      const body = await readBody(request)
      const email = normalizeContact(String(body.email || ''))
      const resetToken = String(body.resetToken || '')
      const password = String(body.password || '')
      if (!isEmail(email) || !resetToken) {
        return sendJson(response, 400, { error: 'Verify your reset code before setting a new password.' })
      }
      if (password.length < 10 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
        return sendJson(response, 400, { error: 'Password must be at least 10 characters and contain at least 1 letter and 1 number.' })
      }
      const rateKey = `${requestIp(request)}:password-reset-complete:${email}`
      if (!allowAttempt(otpAttempts, rateKey, 5, 15 * 60 * 1000)) {
        return sendJson(response, 429, { error: 'Too many password reset attempts. Try again later.' })
      }

      const challenge = readPasswordResetChallenge(email)
      if (
        !challenge?.resetTokenHash ||
        !challenge.resetTokenExpiresAt ||
        challenge.resetTokenExpiresAt <= Date.now() ||
        !matchesResetValue(resetToken, challenge.resetTokenHash)
      ) {
        return sendJson(response, 400, { error: 'Your code verification expired. Verify a new reset code.' })
      }

      const accounts = readAccounts()
      const accountIndex = accounts.findIndex((item) => (
        ['player', 'admin'].includes(item.role) &&
        normalizeContact(item.email || (item.contact?.includes('@') ? item.contact : '')) === email
      ))
      if (accountIndex === -1) {
        deletePasswordResetChallenge(email)
        return sendJson(response, 400, { error: 'Your code verification expired. Request a new reset code.' })
      }

      Object.assign(accounts[accountIndex], hashPassword(password))
      saveAccounts(accounts)
      deletePasswordResetChallenge(email)
      for (const [token, session] of sessions) {
        if (session.username === accounts[accountIndex].username && session.role === accounts[accountIndex].role) {
          sessions.delete(token)
        }
      }
      return sendJson(response, 200, { message: 'Password updated. You can now sign in with your new password.' })
    }

    if (route === 'POST /api/auth/otp') {
      const body = await readBody(request)
      const email = normalizeContact(String(body.email || ''))
      const password = String(body.password || '')
      if (!isEmail(email)) return sendJson(response, 400, { error: 'Enter a valid email address.' })
      if (password.length < 10 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
        return sendJson(response, 400, { error: 'Password must be at least 10 characters and contain at least 1 letter and 1 number.' })
      }
      const rateKey = `${requestIp(request)}:${email}`
      if (!allowAttempt(otpAttempts, rateKey, 3, 60 * 60 * 1000)) {
        return sendJson(response, 429, { error: 'Too many OTP requests. Try again later.' })
      }
      const otp = await sendSignupOtp(email, password)
      await sendEmailNotification(
        email,
        'Your Red Court verification code',
        `Your Red Court verification code is ${otp}.`,
      )
      return sendJson(response, 200, { message: 'Verification code sent. Check your email.' })
    }

    if (route === 'POST /api/auth/register') {
      const body = await readBody(request)
      const name = String(body.name || '').trim()
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      const phone = normalizeContact(String(body.phone || ''))
      const email = normalizeContact(String(body.email || ''))
      const otp = String(body.otp || '')
      if (name.length < 2 || name.length > 100) {
        return sendJson(response, 400, { error: 'Name must be between 2 and 100 characters.' })
      }
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
        return sendJson(response, 400, { error: 'Username must be 3-32 characters using letters, numbers, dots, dashes or underscores.' })
      }
      if (password.length < 10 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
        return sendJson(response, 400, { error: 'Password must be at least 10 characters and contain at least 1 letter and 1 number.' })
      }
      if (!/^\d{11}$/.test(phone)) return sendJson(response, 400, { error: 'Contact number must contain exactly 11 digits.' })
      if (!isEmail(email)) return sendJson(response, 400, { error: 'Enter a valid email address.' })

      const accounts = readAccounts()
      if (accounts.some((account) => account.username.toLowerCase() === username.toLowerCase())) {
        return sendJson(response, 409, { error: 'That username is already in use.' })
      }
      if (accounts.some((account) => (
        account.phone === phone || account.email === email || account.contact === phone || account.contact === email
      ))) {
        return sendJson(response, 409, { error: 'That email address or contact number is already in use.' })
      }

      const role = body.role === 'admin' ? 'admin-pending' : 'player'
      if (role === 'admin-pending' && accounts.filter((account) => account.role === 'admin').length >= ADMIN_LIMIT) {
        return sendJson(response, 409, { error: `The limit of ${ADMIN_LIMIT} admin accounts has been reached.` })
      }

      if (!/^\d{6}$/.test(otp)) return sendJson(response, 400, { error: 'The OTP is invalid or expired.' })
      await verifySignupOtp(email, otp)

      const credentials = hashPassword(password)
      const account = { username, role, name, phone, email, contact: phone, ...credentials }
      accounts.push(account)
      saveAccounts(accounts)
      if (role === 'admin-pending') {
        return sendJson(response, 202, { pendingApproval: true, message: 'Your admin account request was sent for approval.' })
      }
      startSession(response, account)
      return sendJson(response, 201, { user: publicAccount(account) })
    }

    if (route === 'POST /api/auth/login') {
      const body = await readBody(request)
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      const requestedRole = body.role === 'admin' ? 'admin' : 'player'
      const ip = requestIp(request)
      if (!allowAttempt(authAttempts, ip, 10, 15 * 60 * 1000)) {
        return sendJson(response, 429, { error: 'Too many login attempts. Try again later.' })
      }

      const account = readAccounts().find((item) => (
        item.username.toLowerCase() === username.toLowerCase() && item.role === requestedRole
      ))
      const credentials = account || { salt: '00'.repeat(16), hash: scryptSync('invalid-password', '00'.repeat(16), 64).toString('hex') }
      const candidate = scryptSync(password, credentials.salt, 64)
      const expected = Buffer.from(credentials.hash, 'hex')
      const passwordMatches = candidate.length === expected.length && timingSafeEqual(candidate, expected)
      if (!account || !passwordMatches || account.role !== requestedRole) {
        return sendJson(response, 401, { error: 'Username, password or account type is incorrect.' })
      }

      startSession(response, account)
      return sendJson(response, 200, { user: publicAccount(account) })
    }

    if (route === 'GET /api/admin/requests') {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
      const accounts = readAccounts()
      return sendJson(response, 200, {
        requests: accounts
          .filter((account) => account.role === 'admin-pending')
          .map(({ username, contact }) => ({ username, contact })),
        activeAdminCount: accounts.filter((account) => account.role === 'admin').length,
        adminLimit: ADMIN_LIMIT,
      })
    }

    const adminRequestAction = request.method === 'POST'
      ? pathname.match(/^\/api\/admin\/requests\/([^/]+)\/(approve|reject)$/)
      : null
    if (adminRequestAction) {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })

      const username = decodeURIComponent(adminRequestAction[1])
      const action = adminRequestAction[2]
      const accounts = readAccounts()
      const requestIndex = accounts.findIndex((account) => (
        account.role === 'admin-pending' && account.username.toLowerCase() === username.toLowerCase()
      ))
      if (requestIndex === -1) return sendJson(response, 404, { error: 'Admin request not found.' })

      if (action === 'approve') {
        const activeAdminCount = accounts.filter((account) => account.role === 'admin').length
        if (activeAdminCount >= ADMIN_LIMIT) {
          return sendJson(response, 409, { error: `The limit of ${ADMIN_LIMIT} admin accounts has been reached.` })
        }
        accounts[requestIndex].role = 'admin'
      } else {
        accounts.splice(requestIndex, 1)
      }

      saveAccounts(accounts)
      return sendJson(response, 200, {
        ok: true,
        activeAdminCount: accounts.filter((account) => account.role === 'admin').length,
      })
    }

    if (route === 'POST /api/auth/logout') {
      const session = readSession(request)
      if (session) sessions.delete(session.token)
      return sendJson(response, 200, { ok: true }, {
        'Set-Cookie': 'redcourt_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
      })
    }

    if (route === 'DELETE /api/auth/account') {
      const session = readSession(request)
      if (session?.account?.role !== 'admin') return sendJson(response, 403, { error: 'Admin access required.' })
      const configuredAdmin = process.env.ADMIN_USERNAME?.trim()
      if (configuredAdmin?.toLowerCase() === session.account.username.toLowerCase()) {
        return sendJson(response, 409, { error: 'This account is configured as the server bootstrap admin. Remove ADMIN_USERNAME and ADMIN_PASSWORD before deleting it.' })
      }

      const accounts = readAccounts()
      const accountIndex = accounts.findIndex((account) => (
        account.username === session.account.username && account.role === 'admin'
      ))
      if (accountIndex === -1) return sendJson(response, 401, { error: 'Admin account not found.' })
      if (accounts.filter((account) => account.role === 'admin').length <= 1) {
        return sendJson(response, 409, { error: 'At least one active admin account must remain.' })
      }

      for (const [token, activeSession] of sessions) {
        if (activeSession.username === session.account.username && activeSession.role === 'admin') sessions.delete(token)
      }
      accounts.splice(accountIndex, 1)
      saveAccounts(accounts)
      return sendJson(response, 200, { ok: true }, {
        'Set-Cookie': 'redcourt_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
      })
    }

    return sendJson(response, 404, { error: 'Not found.' })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Request failed.'
    const status = error instanceof Error && 'status' in error && typeof error.status === 'number'
      ? error.status
      : /not configured|provider could not send/i.test(message) ? 503 : 400
    return sendJson(response, status, { error: message })
  }
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Red Court auth API listening on http://0.0.0.0:${PORT}`)
})