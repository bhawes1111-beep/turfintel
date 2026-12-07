import { Fragment, useState } from 'react'
import { useSelectedCourseId } from '../../../utils/courses/courseStore'
import { useAttendanceRows } from './useAttendance'

export default function EmployeeAttendance() {
  const courseId = useSelectedCourseId()
  const today = new Date().toLocaleDateString('sv-SE')
  const [date, setDate] = useState(today.slice(0, 8) + '01')
  const [end, setEnd] = useState(today)
  const [expanded, setExpanded] = useState(null)
  const valid = date && end && end >= date && Date.parse(end) - Date.parse(date) <= 366 * 86400000
  const [result] = useAttendanceRows(courseId && valid
    ? '/api/employee-attendance?' + new URLSearchParams({ courseId, date, end })
    : null)

  return (
    <section aria-label="Time and attendance">
      <h2>Time &amp; Attendance</h2>
      <label> From <input type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
      {' '}
      <label> Through <input type="date" value={end} onChange={e => setEnd(e.target.value)} /></label>
      {!valid && <p role="status">Select a valid range of up to one year.</p>}
      {valid && !result && <p role="status">Loading attendance...</p>}
      {result?.error && <p role="alert">Attendance could not be loaded.</p>}
      {result?.rows?.length === 0 && <p>No employees found.</p>}
      {!!result?.rows?.length && (
        <table style={{ width: '100%', textAlign: 'left' }}>
          <thead><tr><th>Employee</th><th>Recorded present</th><th>Late</th><th>Call outs</th><th>Last check-in date</th></tr></thead>
          <tbody>
            {result.rows.map(row => (
              <Fragment key={row.id}>
                <tr>
                  <th scope="row">
                    <button
                      type="button"
                      aria-expanded={expanded === row.id}
                      onClick={() => setExpanded(current => current === row.id ? null : row.id)}
                      style={{ padding: '10px 4px', minHeight: 44, textAlign: 'left' }}
                    >
                      <span aria-hidden="true">{expanded === row.id ? '-' : '+'}</span> {row.name}
                    </button>
                  </th>
                  <td>{row.days}</td><td>{row.late}</td><td>{row.callOut}</td><td>{row.lastDate ?? '-'}</td>
                </tr>
                {expanded === row.id && (
                  <tr><td colSpan={5}>
                    {row.incidents?.length ? (
                      <ul aria-label={`Attendance history for ${row.name}`}>
                        {row.incidents.map(incident => (
                          <li key={incident.date}>
                            <time dateTime={incident.date}>{incident.date}</time>
                            {' · '}{incident.status === 'late' ? 'Late' : 'Call Out'}
                            {incident.arrivalTime && <> · Arrived at <time dateTime={incident.arrivalTime}>{incident.arrivalTime}</time></>}
                          </li>
                        ))}
                      </ul>
                    ) : <p>No late arrivals or call outs in this date range.</p>}
                  </td></tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
