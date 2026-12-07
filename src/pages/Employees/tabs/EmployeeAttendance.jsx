import { useState } from 'react'
import { useSelectedCourseId } from '../../../utils/courses/courseStore'
import { useAttendanceRows } from './useAttendance'

export default function EmployeeAttendance() {
  const courseId = useSelectedCourseId()
  const today = new Date().toLocaleDateString('sv-SE')
  const [date, setDate] = useState(today.slice(0, 8) + '01')
  const [end, setEnd] = useState(today)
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
              <tr key={row.id}><td>{row.name}</td><td>{row.days}</td><td>{row.late}</td><td>{row.callOut}</td><td>{row.lastDate ?? '-'}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
