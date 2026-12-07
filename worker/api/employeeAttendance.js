import { actorCanAccessCourse, actorHasPermission } from '../lib/actor.js'
import { badRequest, json, notFound } from '../lib/json.js'

export function isAttendanceDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export async function employeeAttendance(env, request, actor, courseId, params) {
  if (!actor) return json({ error: 'Unauthorized' }, 401)
  const summary = params.has('end')
  const permission = summary ? 'canViewEmployeePrivate' : 'canEditAssignments'
  if (!courseId || !actorCanAccessCourse(actor, courseId) || !actorHasPermission(actor, permission)) {
    return json({ error: 'Forbidden' }, 403)
  }
  const date = params.get('date')
  if (!isAttendanceDate(date)) return badRequest('A valid date is required')
  if (request.method === 'GET') {
    if (summary) {
      const end = params.get('end')
      if (!isAttendanceDate(end) || end < date || Date.parse(end) - Date.parse(date) > 366 * 86400000) {
        return badRequest('Select a valid range of up to one year')
      }
      const { results } = await env.DB.prepare(`
        SELECT e.id, e.name, COUNT(CASE WHEN a.status IN ('present', 'late') THEN 1 END) AS days,
               COUNT(CASE WHEN a.status = 'late' THEN 1 END) AS late,
               COUNT(CASE WHEN a.status = 'call_out' THEN 1 END) AS callOut,
               MAX(CASE WHEN a.status IN ('present', 'late') THEN a.attendance_date END) AS lastDate,
               json_group_array(json_object('date', a.attendance_date, 'status', a.status, 'arrivalTime', a.arrival_time))
                 FILTER (WHERE a.status IN ('late', 'call_out')) AS incidents
          FROM crew_employees e
          LEFT JOIN employee_attendance a ON a.employee_id = e.id
           AND a.course_id = e.course_id AND a.attendance_date BETWEEN ? AND ?
         WHERE e.course_id = ?
         GROUP BY e.id, e.name ORDER BY e.name COLLATE NOCASE
      `).bind(date, end, courseId).all()
      return json(results.map(row => ({
        ...row,
        incidents: JSON.parse(row.incidents).sort((a, b) => b.date.localeCompare(a.date)),
      })))
    }
    const { results } = await env.DB.prepare(`
      SELECT employee_id AS employeeId, checked_in_at AS checkedInAt, status, arrival_time AS arrivalTime
        FROM employee_attendance WHERE course_id = ? AND attendance_date = ?
    `).bind(courseId, date).all()
    return json(results)
  }
  if (request.method !== 'POST' || summary) return json({ error: 'Method not allowed' }, 405)
  const body = await request.json().catch(() => null)
  if (typeof body?.employeeId !== 'string' ||
      !['late', 'call_out'].includes(body.status) || typeof body.checked !== 'boolean') {
    return badRequest('Employee and attendance status are required')
  }
  if (body.arrivalTime != null && (
    body.status !== 'late' || !body.checked || typeof body.arrivalTime !== 'string' ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.arrivalTime)
  )) return badRequest('Enter a valid arrival time for a late arrival')
  const employee = await env.DB.prepare('SELECT id FROM crew_employees WHERE id = ? AND course_id = ?')
    .bind(body.employeeId, courseId).first()
  if (!employee) return notFound('Employee not found')
  const sql = body.checked
    ? `INSERT INTO employee_attendance (course_id, attendance_date, employee_id, status, arrival_time) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(course_id, attendance_date, employee_id) DO UPDATE SET status = excluded.status,
       arrival_time = excluded.arrival_time`
    : 'DELETE FROM employee_attendance WHERE course_id = ? AND attendance_date = ? AND employee_id = ? AND status = ?'
  const values = [courseId, date, employee.id, body.status]
  if (body.checked) values.push(body.arrivalTime ?? null)
  await env.DB.prepare(sql).bind(...values).run()
  return json({ ok: true })
}
