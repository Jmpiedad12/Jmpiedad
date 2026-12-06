import nodemailer from 'nodemailer'

const emailConfigurationError = (message: string) => Object.assign(new Error(message), { status: 503 })

type ReservationAccount = {
  username: string
  role: string
  name?: string
  email?: string
  phone?: string
  contact?: string | null
}

type ReservationBooking = {
  id: string
  date: string
  slots: { courtId: number; time: string; durationMinutes?: number }[]
  sport: string
  totalPrice?: number
  deposit: number
  racketRental?: boolean
  racketRentalQuantity?: number
  shuttlecockQuantity?: number
  paymentBank?: string
  paymentReference?: string
  paymentProof?: string
}

type EmailAttachment = {
  filename: string
  content: string
  encoding: 'base64'
  contentType: string
}

export const sendEmailNotification = async (
  to: string,
  subject: string,
  text: string,
  attachments?: EmailAttachment[],
) => {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com'
  const port = Number(process.env.SMTP_PORT || 465)
  const user = process.env.SMTP_USER
  const password = process.env.SMTP_PASS
  const from = process.env.SMTP_FROM || user

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw emailConfigurationError('SMTP_PORT must be a valid port number.')
  }
  if (!user || !password || !from) {
    throw emailConfigurationError('Email notifications are not configured. Set SMTP_USER and SMTP_PASS.')
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass: password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  })

  try {
    await transporter.sendMail({ from, to, subject, text, attachments })
  } catch (error) {
    console.error('Google SMTP email delivery failed:', error)
    throw emailConfigurationError('Google SMTP could not send the email. Check SMTP_USER, SMTP_PASS, SMTP_HOST, and SMTP_PORT.')
  }
}

const formatReservationTime = (time: string, durationMinutes = 60) => {
  const format = (minutes: number) => {
    const hour = Math.floor(minutes / 60) % 24
    const minute = minutes % 60
    return `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''} ${hour < 12 ? 'AM' : 'PM'}`
  }
  const start = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
  const end = start + durationMinutes
  const startLabel = format(start)
  const endLabel = format(end)
  return `${startLabel}–${endLabel}`
}

export const notifyAdminsOfNewReservation = async (
  booking: ReservationBooking,
  player: ReservationAccount,
  accounts: ReservationAccount[],
) => {
  const activeAdmins = accounts.filter((account) => account.role === 'admin')
  const adminEmails = activeAdmins.map((account) => (
    account.email?.trim() || (account.contact?.includes('@') ? account.contact.trim() : '')
  ))
  const adminsWithoutEmail = adminEmails.filter((email) => !email).length
  if (adminsWithoutEmail > 0) {
    console.error(`${adminsWithoutEmail} active admin account(s) have no email address for reservation notifications.`)
  }
  const recipients = [...new Map(adminEmails
    .filter(Boolean)
    .map((email) => [email.toLowerCase(), email])).values()]

  if (recipients.length === 0) {
    console.error('New reservation notification could not be sent: no admin email addresses are configured.')
    return
  }

  const fullName = player.name?.trim() || player.username
  const playerEmail = player.email || (player.contact?.includes('@') ? player.contact : '')
  const playerPhone = player.phone || (player.contact && !player.contact.includes('@') ? player.contact : '')
  const reservationDate = new Intl.DateTimeFormat('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${booking.date}T00:00:00.000Z`))
  const courtTimes = booking.slots.map((slot) => (
    `Court ${slot.courtId}: ${formatReservationTime(slot.time, slot.durationMinutes)}`
  )).join('\n') || 'No court time (equipment only)'
  const addOns = [
    (booking.racketRentalQuantity ?? (booking.racketRental ? 1 : 0)) > 0
      ? `Racket rentals: ${booking.racketRentalQuantity ?? 1}`
      : null,
    booking.shuttlecockQuantity ? `Shuttlecocks: ${booking.shuttlecockQuantity}` : null,
  ].filter(Boolean).join(', ') || 'None'
  const text = [
    'A new Red Court reservation is awaiting admin approval.',
    '',
    `Reservation ID: ${booking.id}`,
    `Player: ${fullName} (@${player.username})`,
    `Phone: ${playerPhone || 'Not provided'}`,
    `Email: ${playerEmail || 'Not provided'}`,
    `Date: ${reservationDate}`,
    `Court and time:\n${courtTimes}`,
    `Sport: ${booking.sport}`,
    `Add-ons: ${addOns}`,
    `Total: PHP ${(booking.totalPrice ?? 0).toFixed(2)}`,
    `Amount due now: PHP ${booking.deposit.toFixed(2)}`,
    `Payment bank/provider: ${booking.paymentBank || 'Not provided'}`,
    `Payment reference: ${booking.paymentReference || 'Not provided'}`,
    booking.paymentProof ? 'Payment screenshot: attached' : 'Payment screenshot: not provided',
    'Status: Pending approval',
  ].join('\n')
  const proofMatch = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(booking.paymentProof || '')
  const attachments: EmailAttachment[] = proofMatch ? [{
    filename: `payment-proof-${booking.id}.${proofMatch[1] === 'jpeg' ? 'jpg' : proofMatch[1]}`,
    content: proofMatch[2],
    encoding: 'base64',
    contentType: `image/${proofMatch[1]}`,
  }] : []
  const results = await Promise.allSettled(recipients.map((recipient) => (
    sendEmailNotification(recipient, `New Red Court reservation ${booking.id}`, text, attachments)
  )))
  const failures = results.filter((result) => result.status === 'rejected')
  for (const failure of failures) {
    if (failure.status === 'rejected') {
      console.error('New reservation admin email notification failed:', failure.reason)
    }
  }
}
