import { useEffect, useState } from 'react'

async function attendanceRequest(url, change) {
  const response = await fetch(url, change && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
  })
  if (!response.ok) throw new Error('Attendance request failed')
  return response.json()
}

export function useAttendanceRows(url) {
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!url) return
    let current = true
    attendanceRequest(url).then(
      rows => { if (current) setResult({ url, rows }) },
      () => { if (current) setResult({ url, error: true }) },
    )
    return () => { current = false }
  }, [url])
  return [url && result?.url === url ? result : null, setResult]
}

export function useDailyAttendance(courseId, date) {
  const url = '/api/employee-attendance?' + new URLSearchParams({ courseId, date })
  const [result, setResult] = useAttendanceRows(courseId ? url : null)
  const [pending, setPending] = useState(null)
  const [failedUrl, setFailedUrl] = useState(null)

  async function toggle(employeeId, status, checked, arrivalTime) {
    setPending(url)
    setFailedUrl(null)
    try {
      await attendanceRequest(url, { employeeId, status, checked, arrivalTime })
      setResult(previous => {
        if (previous?.url !== url || !previous.rows) return previous
        const rows = previous.rows.filter(row => row.employeeId !== employeeId || (!checked && row.status !== status))
        if (checked) rows.push({ employeeId, status, arrivalTime })
        return { url, rows }
      })
    } catch {
      setFailedUrl(url)
    } finally {
      setPending(null)
    }
  }

  return { rows: result?.rows, error: result?.error || failedUrl === url, pending, toggle }
}
