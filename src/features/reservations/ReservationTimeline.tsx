import { bookingStatusLabel, formatDateTime, type Booking } from './reservations'

export function ReservationTimeline({ booking }: { booking: Booking }) {
  const history = booking.statusHistory?.length
    ? booking.statusHistory
    : [{ status: booking.status, at: booking.createdAt || '', message: 'Reservation status recorded.' }]
  const states = ['pending', 'confirmed', 'rejected', 'cancelled', 'completed']
  const currentStatus = states.includes(booking.status) ? booking.status : 'pending'
  const historyByStatus = new Map(history.map((entry) => [entry.status, entry]))

  return (
    <ol className="status-timeline" aria-label="Reservation status timeline">
      {states.map((status) => {
        const entry = historyByStatus.get(status)
        const isActive = status === currentStatus
        const isReached = Boolean(entry)

        return (
          <li
            className={`timeline-step ${status}${isReached ? ' is-reached' : ''}${isActive ? ' is-active' : ''}`}
            key={status}
          >
            <strong>{bookingStatusLabel(status)}</strong>
            {entry ? (
              <>
                <span>{entry.message}</span>
                {entry.at ? <time dateTime={entry.at}>{formatDateTime(entry.at)}</time> : null}
              </>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}
