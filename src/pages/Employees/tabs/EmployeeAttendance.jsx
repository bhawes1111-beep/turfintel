import { useState } from 'react'
import { useSelectedCourseId } from '../../../utils/courses/courseStore'
import { useAttendanceRows } from './useAttendance'

function printAttendance(row, date, end) {
  const preview = window.open('', '_blank')
  if (!preview) return false
  preview.opener = null
  const doc = preview.document
  doc.title = `Time & Attendance - ${row.name}`
  const add = (parent, tag, content) => {
    const element = doc.createElement(tag)
    element.textContent = content
    parent.append(element)
    return element
  }
  add(doc.head, 'style', `
    body { color: #171f19; font: 15px/1.5 system-ui, sans-serif; }
    main { max-width: 48rem; margin: 24px auto; padding: 0 16px; }
    h1, h2 { color: #173b22; margin-bottom: 4px; overflow-wrap: anywhere; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #bbb; }
    tr { break-inside: avoid; }
    @media print { button { display: none; } main { margin: 0; padding: 0; } }
  `)
  const main = add(doc.body, 'main', '')
  const print = add(main, 'button', 'Print / Save PDF')
  print.addEventListener('click', () => preview.print())
  add(main, 'h1', 'Time & Attendance')
  add(main, 'h2', row.name)
  add(main, 'p', `${date} through ${end}`)
  add(main, 'p', `Recorded present: ${row.days} | Late: ${row.late} | Call outs: ${row.callOut}`)
  if (row.lastDate) add(main, 'p', `Last check-in: ${row.lastDate}`)
  if (row.incidents?.length) {
    const table = add(main, 'table', '')
    const header = add(add(table, 'thead', ''), 'tr', '')
    for (const label of ['Date', 'Status', 'Arrival time']) add(header, 'th', label).scope = 'col'
    const body = add(table, 'tbody', '')
    for (const incident of row.incidents) {
      const line = add(body, 'tr', '')
      const late = incident.status === 'late'
      add(line, 'td', incident.date)
      add(line, 'td', late ? 'Late' : 'Call Out')
      add(line, 'td', late ? incident.arrivalTime || 'Not recorded' : '-')
    }
  } else {
    add(main, 'p', 'No late arrivals or call outs in this date range.')
  }
  return true
}

export default function EmployeeAttendance() {
  const courseId = useSelectedCourseId()
  const today = new Date().toLocaleDateString('sv-SE')
  const [date, setDate] = useState(today.slice(0, 8) + '01')
  const [end, setEnd] = useState(today)
  const [expanded, setExpanded] = useState(null)
  const [printError, setPrintError] = useState(false)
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
      {printError && <p role="alert">Allow pop-ups to open the attendance print preview.</p>}
      {result?.rows?.length === 0 && <p>No employees found.</p>}
      {!!result?.rows?.length && (
        <div>
            {result.rows.map(row => (
              <div key={row.id}>
                    <button
                      type="button"
                      aria-expanded={expanded === row.id}
                      onClick={() => setExpanded(current => current === row.id ? null : row.id)}
                      style={{ padding: '10px 4px', minHeight: 44, textAlign: 'left' }}
                    >
                      <span aria-hidden="true">{expanded === row.id ? '-' : '+'}</span> {row.name}
                    </button>
                {expanded === row.id && (
                  <div style={{ paddingInlineStart: 16 }}>
                    <button type="button" style={{ minHeight: 44 }}
                      onClick={() => setPrintError(!printAttendance(row, date, end))}>
                      Print attendance
                    </button>
                    <p>Recorded present: {row.days} · Late: {row.late} · Call outs: {row.callOut}</p>
                    {row.lastDate && <p>Last check-in: {row.lastDate}</p>}
                    {row.incidents?.length ? (
                      <ul aria-label={`Attendance history for ${row.name}`}>
                        {row.incidents.map(incident => (
                          <li key={incident.date}>
                            <time dateTime={incident.date}>{incident.date}</time>
                            {' · '}{incident.status === 'late' ? 'Late' : 'Call Out'}
                            {incident.status === 'late' && (
                              incident.arrivalTime
                                ? <> · Arrived at <time dateTime={incident.arrivalTime}>{incident.arrivalTime}</time></>
                                : ' · Arrival time not recorded'
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : <p>No late arrivals or call outs in this date range.</p>}
                  </div>
                )}
              </div>
            ))}
        </div>
      )}
    </section>
  )
}
