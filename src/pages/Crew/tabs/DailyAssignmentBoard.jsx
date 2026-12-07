// Phase 11 — Daily Assignment Board (employee-first workflow).
//
// Replaces the task-first sections of CrewAssignments. Morning workflow:
//   1. Show the day's employees (scheduled, with active fallback).
//   2. Each row has a task dropdown — pick what the operator is doing.
//   3. The Equipment button opens a modal listing course equipment
//      with derived status; the supervisor links machines to the row.
//
// No new schema. Reuses the Phase 10 crew_assignment_id linkage to
// surface chips next to the operator on the Display Board.

import { useEffect, useMemo, useRef, useState, Fragment } from 'react'
import {
  createCrewAssignment,
  deleteCrewAssignment,
  patchCrewAssignment,
  createEquipmentReservation,
  patchEquipmentReservation,
  refreshAssignmentsData,
} from '../../../utils/assignments/assignmentsStore'
import { createCalendarEvent } from '../../../utils/calendar/calendarStore'
import { useSelectedCourseId } from '../../../utils/courses/courseStore'
import { useDailyAttendance } from '../../Employees/tabs/useAttendance'
import { useToast } from '../../../utils/feedback/toastContext'
import { useEmployeeSchedulesData } from '../../../utils/schedules/schedulesStore'
// Phase E.2 — per-date schedule overrides (off / sick / vacation for
// today only, without rewriting the recurring weekly grid). The DAB
// merges overrides over the recurring grid so an operator marked off
// today never appears as an assignable row, even if their Wednesday
// recurring rule says "scheduled".
import {
  useScheduleOverridesData,
  createScheduleOverride,
  patchScheduleOverride,
} from '../../../utils/schedules/scheduleOverridesStore'
// Phase E.4 — shared daily schedule merge helpers used by both the
// DAB and the kiosk. Single source of truth for "override wins over
// recurring, fall back to all-active when nothing is configured".
import {
  buildScheduleByEmployeeForDate,
  isEmployeeAssignableForDate,
} from '../../../utils/schedules/dailyScheduleMerge'
// Phase 9C.5d — Translation controls. The refresh hooks for the two
// other stores pull fresh title_es / body_es / message_es values into
// client state after a successful sweep, so the DAB notes inputs and
// any active marquee admin view see the new translations immediately.
import { refreshOperationsNotesData } from '../../../utils/operations/notesStore'
import { refreshAlertsData } from '../../../utils/alerts/alertsStore'
import { runTranslationSweep, scheduleTranslationSweep } from '../../../utils/translate/translateClient'
import { useAuth } from '../../../context/AuthContext'
import EquipmentPickerModal from './EquipmentPickerModal'
import TasksManagerModal from './TasksManagerModal'
// Phase 9C.11 — Reusable task library. The dropdown reads its options
// from active task_templates rows instead of (a) per-day calendar_events
// for non-Crosswinds courses, or (b) the legacy hardcoded Crosswinds
// task list. Selecting a template still creates / finds a calendar_event
// for selectedDate via pickOrCreateEventForTask so the downstream
// crew_assignment + kiosk join paths are unchanged.
import { useTaskTemplatesData } from '../../../utils/tasks/taskTemplateStore'
import {
  useTaskCategoriesData,
  normalizeTaskCategorySlug,
} from '../../../utils/tasks/taskCategoryStore'
// Phase 9C.18 — Capture morning-workflow friction without making the
// supervisor leave the board. Reuses the Phase 31 pilot_feedback table
// + /api/pilot-feedback endpoint via the existing createFeedback
// helper; no new schema or worker route is added.
import { createFeedback } from '../../../utils/feedback/feedbackStore'
import {
  fetchAssignmentBoardPublication,
  postAssignmentBoard,
} from '../../../utils/assignments/assignmentBoardPublication'
import {
  deleteAttachment,
  uploadAttachment,
  useAttachmentsForParent,
} from '../../../utils/attachments/attachmentsStore'
import AssignmentPhotoViewer from '../../../components/assignments/AssignmentPhotoViewer'
import styles from './DailyAssignmentBoard.module.css'

// Phase 8A.3a — Crosswinds-only Notes + Status per assignment row.
// The crew_assignments table already carries `notes` and `status`
// columns; this slice just surfaces them in the UI. Status options
// match the TaskTracker vocabulary the user requested. Legacy
// 'assigned' / 'pending' rows render as planned until a steward chooses
// a new value (no DB rewrite).
const CROSSWINDS_COURSE_ID = 'crossroads-gc'
const ASSIGNMENT_STATUS_OPTIONS = ['planned', 'in-progress', 'weather-delay', 'complete']
const ASSIGNMENT_STATUS_LABELS = {
  planned:       'Planned',
  'in-progress': 'In Progress',
  'weather-delay': 'Weather Delay',
  complete:      'Complete',
}

const AVAILABILITY_OPTIONS = [
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'off',       label: 'Off' },
  { value: 'vacation',  label: 'Vacation' },
  { value: 'sick',      label: 'Sick' },
]
const AVAILABILITY_VALUES = new Set(AVAILABILITY_OPTIONS.map(option => option.value))

// Phase DAB.10b — Ordinal labels for additional jobs. Index 1 = "2nd
// Job" (the primary/1st job in the main row gets no label to keep
// the morning-workflow muscle memory intact). Index 4+ falls through
// to "Job N" via the inline fallback at the call site so an
// employee with 7 jobs still gets readable labels even though that's
// not a normal workflow.
const ORDINAL_LABELS = ['1st Job', '2nd Job', '3rd Job', '4th Job']
const ASSIGNMENT_STATUS_DEFAULT = 'planned'

function TaskOptions({ groups }) {
  return groups.map(group => (
    <optgroup key={group.key} label={group.label}>
      {group.templates.map(template => (
        <option key={template.id} value={template.id}>{template.name}</option>
      ))}
    </optgroup>
  ))
}

function SubJobsEditor({ assignment, groups, disabled, onAdd, onRemove, label }) {
  if (!assignment) return null
  const subJobs = Array.isArray(assignment.subJobs) ? assignment.subJobs : []
  return (
    <div className={styles.subJobsEditor}>
      {subJobs.length > 0 && (
        <div className={styles.subJobList} aria-label={`${label} sub-jobs`}>
          {subJobs.map(subJob => (
            <span key={subJob.id} className={styles.subJobChip}>
              <span>{subJob.name}</span>
              <button
                type="button"
                onClick={() => onRemove(subJob.id)}
                disabled={disabled}
                aria-label={`Remove sub-job ${subJob.name}`}
                title="Remove sub-job"
              >x</button>
            </span>
          ))}
        </div>
      )}
      <select
        className={styles.subJobSelect}
        value=""
        onChange={event => {
          if (event.target.value) onAdd(event.target.value)
        }}
        disabled={disabled}
        aria-label={`Add a sub-job to ${label}`}
      >
        <option value="">+ Add sub-job</option>
        <TaskOptions groups={groups} />
      </select>
    </div>
  )
}

function normalizeAssignmentStatus(raw) {
  if (raw === 'assigned' || raw === 'pending' || raw == null || raw === '') return ASSIGNMENT_STATUS_DEFAULT
  if (raw === 'completed' || raw === 'done') return 'complete'
  if (ASSIGNMENT_STATUS_OPTIONS.includes(raw)) return raw
  return ASSIGNMENT_STATUS_DEFAULT
}

// Phase 9C.11 — the legacy Crosswinds hardcoded task list (14 names)
// was retired in favor of the reusable task_templates table. The
// original names were seeded into task_templates by
// worker/migrations/0051_task_templates.sql. Supervisors now edit the
// library from the Tasks tab modal at runtime.

function shiftDate(iso, days) {
  const d = new Date(`${iso}T00:00:00`)
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}

function prettyDate(iso) {
  if (!iso) return ''
  const d = new Date(`${iso}T00:00:00`)
  return d.toLocaleDateString(undefined, {
    weekday: 'long', month: 'long', day: 'numeric',
  })
}

const TODAY_ISO = () => new Date().toISOString().slice(0, 10)

// Phase 9C.13 — Task dropdown grouping. Templates are bucketed under
// these labels with `crew` first (the bulk of a morning shift), then
// irrigation / spray / agronomy / maintenance, and `Other` last as the
// catch-all for blank / null / unknown categories. Adding a category
// here is purely UI: TasksManagerModal continues to write whatever
// the supervisor chose into task_templates.category and the dropdown
// gracefully bins unknowns into "Other".
const TASK_CATEGORY_LABELS = {
  crew:        'Crew',
  irrigation:  'Irrigation',
  spray:       'Spray',
  agronomy:    'Agronomy',
  maintenance: 'Maintenance',
  other:       'Other',
}

function startOfAssignmentWeek(iso) {
  const date = new Date(`${iso}T00:00:00`)
  const mondayOffset = (date.getDay() + 6) % 7
  date.setDate(date.getDate() - mondayOffset)
  return date.toISOString().slice(0, 10)
}

function shortWeekDate(iso) {
  return new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, {
    month: 'short', day: 'numeric',
  })
}

const CALENDAR_EVENT_LABELS = {
  outing:      'Outing',
  tournament:  'Tournament',
  'cultural-practice': 'Cultural',
  'course-closure': 'Closure',
  'member-event': 'Member',
  'staff-event': 'Staff',
  vendor:      'Vendor',
  'weather-watch': 'Weather',
  other:       'Event',
  spray:       'Application',
  application: 'Application',
  maintenance: 'Maintenance',
  irrigation:  'Irrigation',
  agronomy:    'Agronomy',
  crew:        'Crew',
}

function calendarEventDate(event) {
  return event?.startDate ?? event?.date ?? ''
}

function calendarEventCategory(event) {
  return event?.eventType ?? event?.category ?? 'event'
}

function isAssignmentTaskCalendarEvent(event) {
  const category = calendarEventCategory(event)
  const sourceId = String(event?.sourceId ?? event?.metadata?.sourceId ?? '')
  const sourceModule = event?.sourceModule ?? event?.metadata?.sourceModule
  return category === 'crew'
    && sourceModule === 'assignment-board'
    && sourceId.startsWith('task-template:')
}

function isManagedEventCalendarEvent(event) {
  const category = calendarEventCategory(event)
  const sourceModule = event?.sourceModule ?? event?.metadata?.sourceModule
  const tags = Array.isArray(event?.tags) ? event.tags : []
  return category === 'outing'
    || category === 'tournament'
    || sourceModule === 'golf-outings-calendar'
    || sourceModule === 'events-calendar'
    || tags.includes('golf-outing')
    || tags.includes('event-calendar')
}

function eventTimeLabel(event) {
  if (event?.startTime && event?.endTime) return `${event.startTime}-${event.endTime}`
  return event?.startTime ?? ''
}

function eventTypeLabel(event) {
  const category = calendarEventCategory(event)
  return CALENDAR_EVENT_LABELS[category]
    ?? category.replace(/-/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())
}

function AssignmentPhotoControl({ assignment, employeeName, jobLabel, uploadedBy }) {
  const toast = useToast()
  const fileInputRef = useRef(null)
  const [uploading, setUploading] = useState(false)
  const [viewerOpen, setViewerOpen] = useState(false)
  const { attachments, loading, refresh } = useAttachmentsForParent(
    'crew_assignment',
    assignment?.id,
    { enabled: Boolean(assignment?.id) },
  )

  if (!assignment?.id) return null

  async function handleFilesSelected(event) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0) return

    const invalid = files.find(file => !file.type.startsWith('image/') || file.size > 8 * 1024 * 1024)
    if (invalid) {
      toast.error('Photos must be image files no larger than 8 MB each.')
      return
    }

    setUploading(true)
    try {
      for (const file of files) {
        await uploadAttachment({
          parentType: 'crew_assignment',
          parentId: assignment.id,
          file,
          caption: `${employeeName} - ${jobLabel}`,
          uploadedBy,
        })
      }
      await refresh()
      toast.success(`${files.length} assignment photo${files.length === 1 ? '' : 's'} added`)
    } catch (error) {
      toast.error(`Photo upload failed: ${error.message}`)
    } finally {
      setUploading(false)
    }
  }

  async function handleDeletePhoto(attachment) {
    try {
      await deleteAttachment(attachment.id)
      await refresh()
      toast.success('Assignment photo deleted')
    } catch (error) {
      toast.error(`Photo delete failed: ${error.message}`)
      throw error
    }
  }

  return (
    <>
      <div className={styles.assignmentPhotoActions}>
        <input
          ref={fileInputRef}
          className={styles.assignmentPhotoInput}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
          multiple
          onChange={handleFilesSelected}
          aria-label={`Add photos for ${employeeName}, ${jobLabel}`}
        />
        <button
          type="button"
          className={styles.assignmentPhotoButton}
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
        >
          {uploading ? 'Uploading...' : 'Add photo'}
        </button>
        {attachments.length > 0 && (
          <button
            type="button"
            className={styles.assignmentPhotoButton}
            data-variant="view"
            onClick={() => setViewerOpen(true)}
          >
            View photos ({attachments.length})
          </button>
        )}
        {loading && attachments.length === 0 && (
          <span className={styles.assignmentPhotoLoading}>Loading photos...</span>
        )}
      </div>
      {viewerOpen && attachments.length > 0 && (
        <AssignmentPhotoViewer
          attachments={attachments}
          title={`${employeeName} - ${jobLabel}`}
          onClose={() => setViewerOpen(false)}
          onDelete={handleDeletePhoto}
        />
      )}
    </>
  )
}

export default function DailyAssignmentBoard({
  employees,
  events,
  crewAssignments,
  equipmentReservations,
  equipment,
}) {
  const toast = useToast()
  const { schedules: weeklySchedules } = useEmployeeSchedulesData()
  const { overrides: scheduleOverrides } = useScheduleOverridesData()
  // Phase 9C.11 — reusable task library. Backs the DAB dropdown.
  const { templates: taskTemplates } = useTaskTemplatesData()
  const { categories: taskCategories } = useTaskCategoriesData()
  const [selectedDate, setSelectedDate] = useState(TODAY_ISO)
  const [modalEmpId,   setModalEmpId]   = useState(null)
  const [modalAssignmentId, setModalAssignmentId] = useState(null)
  const [tasksModalOpen, setTasksModalOpen] = useState(false)
  const [busyEmpId,    setBusyEmpId]    = useState(null)
  const [bulkBusy,     setBulkBusy]     = useState(null)   // 'copy' | 'clear' | null
  const [postingBoard, setPostingBoard] = useState(false)
  const [publicationResult, setPublicationResult] = useState({ key: null, publication: null })

  // Phase 8A.3a — Crosswinds gate. The new Notes + Status columns
  // are only rendered when the active course is Crosswinds. Every
  // other course keeps the existing 4-column table unchanged.
  const courseId        = useSelectedCourseId()
  const isCrosswinds    = courseId === CROSSWINDS_COURSE_ID
  const publicationKey  = `${courseId ?? ''}:${selectedDate}`
  const publicationLoading = publicationResult.key !== publicationKey
  const assignmentPublication = publicationLoading ? null : publicationResult.publication

  useEffect(() => {
    let ignore = false
    fetchAssignmentBoardPublication(selectedDate, courseId)
      .then(publication => {
        if (!ignore) setPublicationResult({ key: publicationKey, publication })
      })
      .catch(() => {
        if (!ignore) setPublicationResult({ key: publicationKey, publication: null })
      })
    return () => { ignore = true }
  }, [selectedDate, courseId, publicationKey])

  // Local draft buffer for the notes input so we save on blur, not
  // on every keystroke. Keyed by assignment id; clears on save.
  const [notesDraft, setNotesDraft] = useState({})

  // Phase 9C.5b2 — Spanish translation draft buffer mirrors the
  // English notesDraft shape and lifecycle. Same save-on-blur,
  // trim-then-no-op-if-equal, clear-on-success semantics.
  const [notesEsDraft, setNotesEsDraft] = useState({})

  // Phase 9C.5d — Translate Now button state. `translating` is the
  // in-flight flag (button disables and shows "Translating…"); the
  // permission gate is recomputed each render via useAuth().can(...).
  // Server-side endpoint already enforces canSystemSettings (9C.5c3b),
  // so this client gate is convenience UX, not the authority.
  const { can, user } = useAuth()
  const canEditAssignments = can('canEditAssignments')
  const attendance = useDailyAttendance(canEditAssignments ? courseId : null, selectedDate)
  const canTranslate = can('canSystemSettings')
  const [translating, setTranslating] = useState(false)

  // Phase 9C.15 — Copy From… modal state. Source date defaults to the
  // previous day; destination is locked to selectedDate so the
  // supervisor can't accidentally rewrite a day they haven't focused.
  // copyOptions follows the spec defaults: tasks + notes on, equipment
  // + overwrite off, skip-existing on (which is also the failure-safe
  // posture if overwrite is somehow toggled without confirmation).
  const [copyModalOpen, setCopyModalOpen] = useState(false)
  // Default source = previous day of selectedDate. Recomputed on each
  // open below in openCopyModal so the supervisor never has to clear
  // a stale date that referenced last week's selectedDate.
  const [copySourceDate, setCopySourceDate] = useState(() => shiftDate(TODAY_ISO(), -1))
  const [copyOptions, setCopyOptions] = useState({
    copyTasks:        true,
    copyNotes:        true,
    copyEquipment:    false,
    skipExisting:     true,
    overwriteExisting: false,
  })

  // Phase 9C.18 — Feedback modal state. Type + Area drive the user
  // selection; the actual server `category` column is derived from
  // type (with translation issues bucketed to "workflow" since the
  // server allowlist doesn't have a "translation" category — context
  // carries the full label). feedbackBusy gates the submit button.
  const [feedbackOpen, setFeedbackOpen]       = useState(false)
  const [feedbackType, setFeedbackType]       = useState('bug')
  const [feedbackArea, setFeedbackArea]       = useState('daily-assignment-board')
  const [feedbackMessage, setFeedbackMessage] = useState('')
  const [feedbackBusy, setFeedbackBusy]       = useState(false)

  // Phase 9C.7 — Per-assignment Spanish regeneration. regeneratingId
  // holds the assignment.id whose Spanish translation is currently
  // being refreshed; only one row regenerates at a time so the user
  // can read the toast feedback cleanly. The button is also disabled
  // while the global Translate Now is running.
  const [regeneratingId, setRegeneratingId] = useState(null)

  // ── Day-scoped derivations ────────────────────────────────────────────
  // Dropdown only surfaces tasks the operator could still perform —
  // cancelled / completed events are filtered out so the dropdown stays
  // a real "what's on the board today" picker.
  const dayEvents = useMemo(() => {
    return events
      .filter(e => (e.startDate ?? e.date) === selectedDate)
      .filter(e => e.status !== 'cancelled' && e.status !== 'completed')
      .sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''))
  }, [events, selectedDate])

  const dayEventIds = useMemo(
    () => new Set(dayEvents.map(e => e.id)),
    [dayEvents],
  )

  const calendarEventsForSelectedDay = useMemo(() => {
    return events
      .filter(e => calendarEventDate(e) === selectedDate)
      .filter(e => !['cancelled', 'deleted'].includes(e.status))
      .filter(isManagedEventCalendarEvent)
      .filter(e => !isAssignmentTaskCalendarEvent(e))
      .sort((a, b) => {
        const ta = a.startTime ?? ''
        const tb = b.startTime ?? ''
        if (ta !== tb) return ta.localeCompare(tb)
        return (a.title ?? '').localeCompare(b.title ?? '')
      })
  }, [events, selectedDate])

  const visibleCalendarEvents = calendarEventsForSelectedDay.slice(0, 3)
  const hiddenCalendarEventCount = Math.max(
    0,
    calendarEventsForSelectedDay.length - visibleCalendarEvents.length,
  )

  const assignmentWeek = useMemo(() => {
    const weekStart = startOfAssignmentWeek(selectedDate)
    const eventById = new Map(events.map(event => [event.id, event]))
    const employeeById = new Map(employees.map(employee => [employee.id, employee]))
    const days = Array.from({ length: 7 }, (_, index) => {
      const date = shiftDate(weekStart, index)
      return {
        date,
        label: new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short' }),
        tasks: [],
      }
    })
    const dayByDate = new Map(days.map(day => [day.date, day]))

    for (const assignment of crewAssignments) {
      if (assignment.status === 'cancelled') continue
      const event = eventById.get(assignment.calendarEventId)
      const date = calendarEventDate(event)
      const day = dayByDate.get(date)
      if (!day || !event) continue
      const employee = employeeById.get(assignment.employeeId)
      day.tasks.push({
        id: assignment.id,
        title: event.title ?? 'Assigned task',
        employee: employee?.name ?? assignment.employeeName ?? 'Unassigned',
        status: normalizeAssignmentStatus(assignment.status),
        order: assignment.jobOrder ?? 0,
      })
    }

    for (const day of days) {
      day.tasks.sort((a, b) => {
        const employeeOrder = a.employee.localeCompare(b.employee)
        if (employeeOrder !== 0) return employeeOrder
        if (a.order !== b.order) return a.order - b.order
        return a.title.localeCompare(b.title)
      })
    }
    return days
  }, [selectedDate, events, employees, crewAssignments])

  // Phase 9C.11 — Active task templates drive the dropdown options. The
  // archived toggle in the Tasks Library modal is intentionally a
  // server-side fetch flag; here we still defensively filter by
  // status === 'active' so archived templates can never leak into the
  // assignment picker even if the underlying store includes them.
  const activeTaskTemplates = useMemo(() => {
    return (taskTemplates ?? [])
      .filter(t => t.status === 'active')
      .sort((a, b) => {
        const sa = a.sortOrder ?? 0
        const sb = b.sortOrder ?? 0
        if (sa !== sb) return sa - sb
        return (a.name ?? '').localeCompare(b.name ?? '')
      })
  }, [taskTemplates])

  const taskCategoryMeta = useMemo(() => {
    const map = new Map()
    for (const c of (taskCategories ?? [])) {
      const key = normalizeTaskCategorySlug(c.slug)
      if (key) map.set(key, c)
    }
    const order = [...map.keys()]
    order.push('other')
    return { map, order }
  }, [taskCategories])

  // Phase 9C.13 — Group active templates by category for an <optgroup>
  // dropdown. Categories appear in TASK_CATEGORY_ORDER; blank / unknown
  // categories bucket to "other" so a template with no category never
  // disappears from the picker. Within a bucket the templates inherit
  // the activeTaskTemplates sort (sortOrder ASC then name ASC), so the
  // supervisor's curated ordering in the Task Library carries through.
  // Empty buckets are filtered out so the dropdown only renders groups
  // that actually have visible templates.
  const groupedActiveTaskTemplates = useMemo(() => {
    const buckets = new Map()
    for (const tmpl of activeTaskTemplates) {
      const raw = normalizeTaskCategorySlug(tmpl.category)
      const key = taskCategoryMeta.map.has(raw) || TASK_CATEGORY_LABELS[raw] ? raw : 'other'
      if (!buckets.has(key)) buckets.set(key, [])
      buckets.get(key).push(tmpl)
    }
    return taskCategoryMeta.order
      .filter(key => buckets.has(key))
      .map(key => ({
        key,
        label:     key === 'other' ? 'Other' : taskCategoryMeta.map.get(key)?.name ?? TASK_CATEGORY_LABELS[key] ?? 'Other',
        templates: buckets.get(key),
      }))
  }, [activeTaskTemplates, taskCategoryMeta])

  // Keep every non-inactive employee visible, including crew marked off,
  // sick, or on vacation. Availability is edited inline below and saved
  // through the same per-date override used by the Schedule tab.
  const selectedDow = useMemo(() => {
    return new Date(`${selectedDate}T00:00:00`).getDay()
  }, [selectedDate])

  // Phase E.2 — Per-date overrides scoped to selectedDate. An override
  // ALWAYS wins over the recurring row; the absence of any rule (no
  // recurring + no override) falls through to the legacy "fallback"
  // path below.
  const overridesByEmpForDate = useMemo(() => {
    const m = new Map()
    for (const o of scheduleOverrides) {
      if (o.effectiveDate !== selectedDate) continue
      m.set(o.employeeId, o)
    }
    return m
  }, [scheduleOverrides, selectedDate])

  // The fallback used to gate purely on `weeklySchedules.length === 0`,
  // but an override-only world (no recurring rules but a per-date row
  // exists) should ALSO honor the override. So fallback now requires
  // BOTH stores empty.
  const usingScheduleFallback = weeklySchedules.length === 0 && scheduleOverrides.length === 0

  const scheduleByEmpForDate = useMemo(
    () => buildScheduleByEmployeeForDate(selectedDate, weeklySchedules, scheduleOverrides),
    [selectedDate, weeklySchedules, scheduleOverrides],
  )

  // Index: scheduleRoleByEmpId for selectedDow. Lets the row render
  // surface a per-day operational role (e.g. "Spray Tech") that
  // overrides the employee's static profile role. Phase E.2 — override
  // role wins when present (matches the merge rule).
  const scheduleRoleByEmpId = useMemo(() => {
    const m = new Map()
    for (const s of weeklySchedules) {
      if (s.dayOfWeek !== selectedDow) continue
      if (s.status !== 'scheduled') continue
      if (s.role) m.set(s.employeeId, s.role)
    }
    for (const o of scheduleOverrides) {
      if (o.effectiveDate !== selectedDate) continue
      if (o.status !== 'scheduled') continue
      if (o.role) m.set(o.employeeId, o.role)
      else if (m.has(o.employeeId) && o.role === null) {
        // Override with explicit null role clears the recurring role.
        m.delete(o.employeeId)
      }
    }
    return m
  }, [weeklySchedules, scheduleOverrides, selectedDow, selectedDate])

  const dayEmployees = useMemo(() => {
    return employees
      .filter(e => e.status !== 'inactive')
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
  }, [employees])

  // Phase E.4 — Per-employee conflict reason for selectedDate. NULL
  // when the employee is genuinely scheduled (assignable path); set
  // when an off/sick/vacation/unscheduled employee is still being
  // shown because they have an active assignment. The row JSX renders
  // a subtle conflict pill when set so the mismatch is visible.
  const conflictByEmpId = useMemo(() => {
    const m = new Map()
    if (usingScheduleFallback) return m
    for (const e of employees) {
      if (e.status === 'inactive') continue
      const merged = scheduleByEmpForDate.get(e.id)
      if (!merged) continue
      if (merged.status === 'scheduled') continue
      m.set(e.id, merged.status)   // 'off' | 'sick' | 'vacation'
    }
    return m
  }, [employees, scheduleByEmpForDate, usingScheduleFallback])

  const availabilityByEmpId = useMemo(() => {
    const m = new Map()
    for (const employee of dayEmployees) {
      const mergedStatus = scheduleByEmpForDate.get(employee.id)?.status
      m.set(employee.id, AVAILABILITY_VALUES.has(mergedStatus) ? mergedStatus : 'scheduled')
    }
    return m
  }, [dayEmployees, scheduleByEmpForDate])

  const availabilitySummary = useMemo(() => {
    let scheduled = 0
    let away = 0
    for (const employee of dayEmployees) {
      if (availabilityByEmpId.get(employee.id) === 'scheduled') scheduled += 1
      else away += 1
    }
    return { scheduled, away }
  }, [dayEmployees, availabilityByEmpId])

  // Index: which crew_assignment row this employee currently holds on
  // selectedDate. We only consider assignments tied to one of today's
  // events (i.e. dayEventIds), so yesterday's leftovers don't show up.
  //
  // Phase DAB.10b — Now supports multiple jobs per employee per day.
  // assignmentsByEmpId returns an ordered array (jobOrder ASC, then
  // startTime ASC as tiebreaker for legacy rows with all jobOrder=0).
  // assignmentByEmpId returns the primary (jobs[0]) and keeps the
  // existing one-task-per-employee single-row callsites byte-identical.
  // additionalJobsByEmpId returns jobs.slice(1) for the new opt-in
  // "+ Add Job" rendering. Single-job employees get no additional
  // rows → no visual change to the morning workflow.
  const assignmentsByEmpId = useMemo(() => {
    const m = new Map()
    for (const a of crewAssignments) {
      if (a.status === 'cancelled') continue
      if (!a.calendarEventId || !dayEventIds.has(a.calendarEventId)) continue
      const empKey = a.employeeId || a.employeeName
      if (!m.has(empKey)) m.set(empKey, [])
      m.get(empKey).push(a)
    }
    // Sort each employee's jobs by jobOrder ASC. Pre-DAB.10a rows
    // all have jobOrder = 0 → fall back to assignedAt timestamp so
    // ordering remains stable.
    for (const arr of m.values()) {
      arr.sort((x, y) => {
        const jx = x.jobOrder ?? 0
        const jy = y.jobOrder ?? 0
        if (jx !== jy) return jx - jy
        return (x.assignedAt ?? '').localeCompare(y.assignedAt ?? '')
      })
    }
    return m
  }, [crewAssignments, dayEventIds])

  // Phase DAB.10b — Backward-compat single-row lookup. Returns the
  // employee's PRIMARY (jobs[0]) so every pre-DAB.10b callsite reads
  // the same shape it always did. Single-job employees → identical
  // behavior. Multi-job employees → callsites that read this Map
  // operate on the 1st Job only (which is intentional: the existing
  // task selector / equipment picker / status dropdown all manage
  // the primary slot, and additional jobs are managed via the new
  // sub-rows rendered below).
  const assignmentByEmpId = useMemo(() => {
    const m = new Map()
    for (const [k, arr] of assignmentsByEmpId.entries()) {
      if (arr.length > 0) m.set(k, arr[0])
    }
    return m
  }, [assignmentsByEmpId])

  // Phase DAB.10b — Additional jobs per employee (everything past
  // the primary). Empty array → render nothing. Used by the new
  // additional-job sub-rows below each employee's primary <tr>.
  const additionalJobsByEmpId = useMemo(() => {
    const m = new Map()
    for (const [k, arr] of assignmentsByEmpId.entries()) {
      if (arr.length > 1) m.set(k, arr.slice(1))
    }
    return m
  }, [assignmentsByEmpId])

  const dayJobCount = useMemo(() => {
    let total = 0
    for (const assignments of assignmentsByEmpId.values()) {
      for (const assignment of assignments) {
        total += 1
        total += Array.isArray(assignment.subJobs) ? assignment.subJobs.length : 0
      }
    }
    return total
  }, [assignmentsByEmpId])

  // Index: reservations linked to a specific crew_assignment, so the
  // row can render per-operator chips inline.
  const reservationsByAssignment = useMemo(() => {
    const m = new Map()
    for (const r of equipmentReservations) {
      if (!r.crewAssignmentId) continue
      if (r.status === 'cancelled' || r.status === 'released') continue
      if (!m.has(r.crewAssignmentId)) m.set(r.crewAssignmentId, [])
      m.get(r.crewAssignmentId).push(r)
    }
    return m
  }, [equipmentReservations])

  // ── Summary chips ─────────────────────────────────────────────────────
  const summary = useMemo(() => {
    const assignedEmps = new Set()
    const linkedByAssignmentIds = new Set()
    for (const a of crewAssignments) {
      if (a.status === 'cancelled') continue
      if (!dayEventIds.has(a.calendarEventId)) continue
      assignedEmps.add(a.employeeId || a.employeeName)
      linkedByAssignmentIds.add(a.id)
    }
    const linkedEquipment = equipmentReservations.filter(r =>
      r.crewAssignmentId
      && linkedByAssignmentIds.has(r.crewAssignmentId)
      && r.status !== 'cancelled'
      && r.status !== 'released',
    ).length
    const eventsWithCrew = new Set(
      crewAssignments
        .filter(a => a.status !== 'cancelled' && dayEventIds.has(a.calendarEventId))
        .map(a => a.calendarEventId),
    )
    const openTasks = dayEvents.filter(e => !eventsWithCrew.has(e.id)).length

    return {
      assigned:   assignedEmps.size,
      unassigned: dayEmployees.filter(employee => (
        availabilityByEmpId.get(employee.id) === 'scheduled'
        && !assignedEmps.has(employee.id)
        && !assignedEmps.has(employee.name)
      )).length,
      linkedEquipment,
      openTasks,
    }
  }, [crewAssignments, equipmentReservations, dayEventIds, dayEvents, dayEmployees, availabilityByEmpId])

  // ── Mutations ─────────────────────────────────────────────────────────
  //
  // Clear / switch flow:
  //   1. PATCH every equipment_reservation linked to the OLD assignment
  //      to crewAssignmentId=null. Reservations stay alive at task level
  //      so the Display Board renders them in the task header via the
  //      Phase 10 fallback chain.
  //   2. DELETE the old crew_assignment.
  //   3. (switch only) CREATE the new crew_assignment for the new event.
  // Step 1 prevents stale orphan crew_assignment_ids; equipment data is
  // preserved, never deleted.
  async function unlinkReservationsFor(assignmentId) {
    const linked = (reservationsByAssignment.get(assignmentId) ?? [])
    if (linked.length === 0) return
    await Promise.allSettled(
      linked.map(r => patchEquipmentReservation(r.id, { crewAssignmentId: null }))
    )
  }

  // Phase 9C.12 — Clears an employee's current assignment for
  // selectedDate, unlinking any equipment reservations first so the
  // equipment remains available at the task header for the next
  // operator to claim. Task selection (the dropdown's non-blank path)
  // goes through handleQuickTaskChange instead, which carries notes +
  // applies template defaults.
  async function handleClear(emp) {
    setBusyEmpId(emp.id)
    try {
      const existing = assignmentByEmpId.get(emp.id) ?? assignmentByEmpId.get(emp.name)
      if (!existing) return
      const linkedCountPrev = (reservationsByAssignment.get(existing.id) ?? []).length
      await unlinkReservationsFor(existing.id)
      await deleteCrewAssignment(existing.id)
      if (isCrosswinds) {
        toast.success(linkedCountPrev > 0
          ? `Cleared ${emp.name}'s assignment. Equipment unlinked.`
          : `Cleared ${emp.name}'s assignment.`)
      } else {
        toast.success(`Cleared task for ${emp.name}`)
      }
    } catch (err) {
      toast.error(`Task update failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  // Phase 9C.12 — Picks an existing crew-type calendar_event for
  // (template, date) or silently creates one. The stable sourceId is
  // keyed off the template id (`task-template:<templateId>:<date>`) so
  // two operators picking the same template on the same day resolve to
  // one event server-side. When creating, the template's default start
  // time / location / notes propagate to the event so a freshly added
  // calendar row carries the supervisor's standing instructions for
  // that task instead of being blank.
  //
  // Accepts a template object now (was: taskName, dateIso, templateId).
  // The ad-hoc fallback shape from 9C.11 is intentionally retired — the
  // only callsite is handleQuickTaskChange and it always has a template.
  async function pickOrCreateEventForTask(template, dateIso) {
    const wanted = (template?.name ?? '').trim().toLowerCase()
    if (!wanted || !dateIso || !template?.id) return null
    const existing = events.find(e =>
      ((e.startDate ?? e.date) === dateIso) &&
      ((e.title ?? '').trim().toLowerCase() === wanted) &&
      (e.eventType === 'crew')
    )
    if (existing) return existing
    return await createCalendarEvent({
      title:        template.name,
      startDate:    dateIso,
      startTime:    template.defaultStartTime || null,
      location:     template.defaultLocation  || null,
      description:  template.defaultNotes     || null,
      eventType:    'crew',
      sourceModule: 'assignment-board',
      sourceId:     `task-template:${template.id}:${dateIso}`,
    })
  }

  // Phase 9C.12 — Quick-task handler with template-default application.
  //
  //   • Empty selection clears via the existing handleClear path.
  //   • New assignment (no existing row): create with notes pre-filled
  //     from template.defaultNotes if non-empty. notesEs is NOT set —
  //     the worker stores notes_es as NULL on POST and the existing
  //     cron sweep / scheduleTranslationSweep flow refills it for
  //     opted-in employees.
  //   • Switching tasks (existing row): PRESERVE the existing row's
  //     notes verbatim. Template defaults are a "first impression"
  //     convenience — the supervisor's customized notes always win.
  //     The legacy delete-then-recreate flow loses notes by definition,
  //     so we now read them off the existing row before deletion and
  //     carry them onto the new row's create payload.
  //
  // Translation sweep fires once at the tail when English notes were
  // actually written (either from a template default or carried over).
  // This is the same scheduleTranslationSweep helper handleNotesBlur
  // already uses, so the debounce window naturally collapses any
  // duplicate triggers if the supervisor changes a few rows quickly.
  async function handleQuickTaskChange(emp, templateId) {
    if (!templateId) return handleClear(emp)
    const template = activeTaskTemplates.find(t => t.id === templateId)
    if (!template) {
      toast.error('Task assignment failed: template not found')
      return
    }
    setBusyEmpId(emp.id)
    try {
      const event = await pickOrCreateEventForTask(template, selectedDate)
      if (!event?.id) {
        toast.error('Task assignment failed: no event id returned')
        return
      }

      const existing       = assignmentByEmpId.get(emp.id) ?? assignmentByEmpId.get(emp.name)
      const linkedCountPrev = existing
        ? (reservationsByAssignment.get(existing.id) ?? []).length
        : 0
      const oldEventTitle = existing
        ? (events.find(e => e.id === existing.calendarEventId)?.title ?? '')
        : ''

      if (existing && existing.calendarEventId === event.id) return // no-op

      // Preserve the existing row's notes verbatim across the
      // delete+recreate boundary; only fall back to the template's
      // default when the row currently has nothing.
      const carriedNotes  = (existing?.notes ?? '').trim()
      const defaultNotes  = (template.defaultNotes ?? '').trim()
      const notesToWrite  = carriedNotes || defaultNotes || null

      if (existing) {
        await unlinkReservationsFor(existing.id)
        await patchCrewAssignment(existing.id, {
          calendarEventId: event.id,
          employeeId:      emp.id,
          employeeName:    emp.name,
          role:            emp.role ?? null,
          status:          ASSIGNMENT_STATUS_DEFAULT,
          notes:           notesToWrite,
          subJobs:         existing.subJobs ?? [],
        })
      } else {
        await createCrewAssignment({
          calendarEventId: event.id,
          employeeId:      emp.id,
          employeeName:    emp.name,
          role:            emp.role ?? null,
          status:          ASSIGNMENT_STATUS_DEFAULT,
          notes:           notesToWrite,
          subJobs:         [],
        })
      }

      if (notesToWrite && canTranslate) {
        scheduleTranslationSweep()
      }

      if (isCrosswinds && existing && linkedCountPrev > 0) {
        toast.success(`${emp.name} → ${template.name} · equipment from ${oldEventTitle} unlinked`)
      } else {
        toast.success(`${emp.name} → ${template.name}`)
      }
    } catch (err) {
      toast.error(`Task assignment failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  // Phase 8A.3a — Notes + Status handlers (Crosswinds-gated render).
  // Both write through patchCrewAssignment, which already does
  // optimistic local update + server reconcile + refresh-on-error.
  function templateIdForAssignment(assignment) {
    if (!assignment) return ''
    const ev = events.find(e => e.id === assignment.calendarEventId)
    const title = (ev?.title ?? '').trim().toLowerCase()
    return activeTaskTemplates.find(tmpl =>
      (tmpl.name ?? '').trim().toLowerCase() === title,
    )?.id ?? ''
  }

  function jobLabelFromOrder(jobOrder) {
    const order = Number.isFinite(Number(jobOrder)) ? Math.floor(Number(jobOrder)) : 0
    return ORDINAL_LABELS[order] ?? `Job ${order + 1}`
  }

  async function handleAdditionalTaskChange(emp, assignment, templateId) {
    if (!assignment) return
    if (!templateId) {
      await handleRemoveAdditionalJob(emp, assignment)
      return
    }
    const template = activeTaskTemplates.find(t => t.id === templateId)
    if (!template) {
      toast.error('Task update failed: template not found')
      return
    }
    setBusyEmpId(emp.id)
    try {
      const event = await pickOrCreateEventForTask(template, selectedDate)
      if (!event?.id) {
        toast.error('Task update failed: no event id returned')
        return
      }
      if (assignment.calendarEventId === event.id) return

      const existingJobs = assignmentsByEmpId.get(emp.id)
        ?? assignmentsByEmpId.get(emp.name)
        ?? []
      if (existingJobs.some(j => j.id !== assignment.id && j.calendarEventId === event.id)) {
        toast.info(`${emp.name} is already assigned to ${template.name}.`)
        return
      }

      const carriedNotes = (assignment.notes ?? '').trim()
      const defaultNotes = (template.defaultNotes ?? '').trim()
      const notesToWrite = carriedNotes || defaultNotes || null
      const linkedCountPrev = (reservationsByAssignment.get(assignment.id) ?? []).length

      await unlinkReservationsFor(assignment.id)
      await deleteCrewAssignment(assignment.id)
      await createCrewAssignment({
        calendarEventId: event.id,
        employeeId:      emp.id,
        employeeName:    emp.name,
        role:            emp.role ?? null,
        status:          normalizeAssignmentStatus(assignment.status),
        notes:           notesToWrite,
        jobOrder:        assignment.jobOrder ?? 0,
        subJobs:         assignment.subJobs ?? [],
      })

      if (notesToWrite && canTranslate) scheduleTranslationSweep()
      toast.success(linkedCountPrev > 0
        ? `${jobLabelFromOrder(assignment.jobOrder)} updated. Equipment unlinked.`
        : `${jobLabelFromOrder(assignment.jobOrder)} updated.`)
    } catch (err) {
      toast.error(`Task update failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  async function handleAddSubJob(emp, assignment, templateId) {
    const template = activeTaskTemplates.find(item => item.id === templateId)
    if (!assignment || !template) return
    const current = Array.isArray(assignment.subJobs) ? assignment.subJobs : []
    if (current.some(item => item.taskTemplateId === template.id)) {
      toast.info(`${template.name} is already a sub-job.`)
      return
    }
    const next = [
      ...current,
      {
        id: globalThis.crypto?.randomUUID?.() ?? `sub-${Date.now()}`,
        taskTemplateId: template.id,
        name: template.name,
      },
    ]
    setBusyEmpId(emp.id)
    try {
      await patchCrewAssignment(assignment.id, { subJobs: next })
    } catch (err) {
      toast.error(`Sub-job add failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  async function handleRemoveSubJob(emp, assignment, subJobId) {
    if (!assignment) return
    const next = (Array.isArray(assignment.subJobs) ? assignment.subJobs : [])
      .filter(item => item.id !== subJobId)
    setBusyEmpId(emp.id)
    try {
      await patchCrewAssignment(assignment.id, { subJobs: next })
    } catch (err) {
      toast.error(`Sub-job removal failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  function handleNotesChange(assignmentId, value) {
    setNotesDraft(prev => ({ ...prev, [assignmentId]: value }))
  }
  async function handleNotesBlur(assignment) {
    if (!assignment) return
    const draft = notesDraft[assignment.id]
    if (draft === undefined) return
    const next = draft.trim()
    const current = (assignment.notes ?? '').trim()
    if (next === current) {
      setNotesDraft(prev => {
        const rest = { ...prev }
        delete rest[assignment.id]
        return rest
      })
      return
    }
    try {
      await patchCrewAssignment(assignment.id, { notes: next })
      setNotesDraft(prev => {
        const rest = { ...prev }
        delete rest[assignment.id]
        return rest
      })
      // Phase 9C.8 — auto-translate the new English note after a brief
      // debounce. Worker NULLs notes_es on PATCH-without-notesEs (9C.5c3
      // English-edit invalidation), so the next sweep refills it
      // automatically. Gated on canTranslate; the worker would 403
      // non-canSystemSettings actors but we don't even fire the
      // request for them.
      if (canTranslate) scheduleTranslationSweep()
    } catch (err) {
      toast.error(`Notes save failed: ${err.message}`)
    }
  }
  // Phase 9C.5b2 — Spanish notes handlers mirror the English ones.
  // patchCrewAssignment(id, { notesEs }) routes through the existing
  // 9C.5b1 CORE_COLUMNS map; no worker change required.
  function handleNotesEsChange(assignmentId, value) {
    setNotesEsDraft(prev => ({ ...prev, [assignmentId]: value }))
  }
  async function handleNotesEsBlur(assignment) {
    if (!assignment) return
    const draft = notesEsDraft[assignment.id]
    if (draft === undefined) return
    const next = draft.trim()
    const current = (assignment.notesEs ?? '').trim()
    if (next === current) {
      setNotesEsDraft(prev => {
        const rest = { ...prev }
        delete rest[assignment.id]
        return rest
      })
      return
    }
    try {
      await patchCrewAssignment(assignment.id, { notesEs: next })
      setNotesEsDraft(prev => {
        const rest = { ...prev }
        delete rest[assignment.id]
        return rest
      })
    } catch (err) {
      toast.error(`Spanish notes save failed: ${err.message}`)
    }
  }
  async function handleStatusChange(assignment, nextStatus) {
    if (!assignment) return
    if (!ASSIGNMENT_STATUS_OPTIONS.includes(nextStatus)) return
    if (normalizeAssignmentStatus(assignment.status) === nextStatus) return
    try {
      await patchCrewAssignment(assignment.id, { status: nextStatus })
    } catch (err) {
      toast.error(`Status save failed: ${err.message}`)
    }
  }

  async function handleAvailabilityChange(employee, nextStatus) {
    if (!employee || !AVAILABILITY_VALUES.has(nextStatus)) return
    const currentStatus = availabilityByEmpId.get(employee.id) ?? 'scheduled'
    if (currentStatus === nextStatus) return

    const existingOverride = overridesByEmpForDate.get(employee.id)
    const merged = scheduleByEmpForDate.get(employee.id)
    setBusyEmpId(employee.id)
    try {
      if (existingOverride) {
        await patchScheduleOverride(existingOverride.id, { status: nextStatus })
      } else {
        await createScheduleOverride({
          employeeId: employee.id,
          effectiveDate: selectedDate,
          status: nextStatus,
          role: merged?.role ?? employee.role ?? null,
          startTime: merged?.startTime ?? null,
          endTime: merged?.endTime ?? null,
          lunchBreakMinutes: merged?.lunchBreakMinutes ?? 30,
          lunchStartTime: merged?.lunchStartTime ?? null,
          lunchEndTime: merged?.lunchEndTime ?? null,
          autoLunchBreak: merged?.autoLunchBreak !== false,
          notes: merged?.notes ?? null,
        })
      }
      const label = AVAILABILITY_OPTIONS.find(option => option.value === nextStatus)?.label ?? nextStatus
      toast.success(`${employee.name} marked ${label.toLowerCase()} for ${prettyDate(selectedDate)}`)
    } catch (err) {
      toast.error(`Availability save failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  // ── Copy Yesterday ────────────────────────────────────────────────────
  //
  // Walk yesterday's crew_assignments and, for each, try to recreate the
  // same operator → task pairing today. Title-match locates today's
  // event; missing tasks and missing employees skip safely. Equipment
  // linkages are recreated as FRESH reservations on today's event, not
  // duplicated rows. Worker dedupes by (event, equipment_name) — if a
  // reservation already exists on today's event for the same equipment
  // we PATCH it to link to the new operator instead of erroring.
  // Phase 9C.16 — Copy Yesterday now delegates to the generalized
  // copyAssignmentsFromDate helper added in 9C.15, fixing two real
  // morning-workflow bugs the legacy implementation carried:
  //
  //   1. The legacy version only carried operators whose task already
  //      existed on the destination day (dayEvents.find by title), so
  //      a freshly-arrived supervisor with an EMPTY destination board
  //      saw "Copied 0 assignments · N skipped" — the most common
  //      morning case silently failed. The shared helper find-or-
  //      creates the destination event via pickOrCreateDestinationEvent
  //      so an empty board works as expected.
  //
  //   2. The legacy version dropped source notes entirely (no `notes:`
  //      on the create payload). The shared helper carries English
  //      notes when the option is on, which matches what supervisors
  //      expect from a "copy" action — and the manual-Spanish-wins
  //      contract is preserved because notesEs is still never copied.
  //
  // The defaults below mirror the shortcut's historical intent: tasks
  // + notes + equipment all carry, existing destination rows are
  // skipped (so today's hand-assignments aren't clobbered). overwrite
  // is left to the Copy From… flow where the supervisor opts in via
  // the modal's radio pair + confirm dialog.
  async function handleCopyYesterday() {
    const yesterdayIso = shiftDate(selectedDate, -1)
    await copyAssignmentsFromDate(yesterdayIso, selectedDate, {
      copyTasks:         true,
      copyNotes:         true,
      copyEquipment:     true,
      skipExisting:      true,
      overwriteExisting: false,
    })
  }

  // ── Copy From… (Phase 9C.15) ────────────────────────────────────────
  // Generalizes the Copy Yesterday workflow to any source date and
  // adds per-row options. Reuses every safety path the in-house
  // Crosswinds workflow has accumulated:
  //   • Skip cancelled source assignments (matches Copy Yesterday).
  //   • Match employees by employeeId first, name as a fallback only.
  //   • Reuse destination calendar_event when one already exists for
  //     (title, eventType, destinationDate); otherwise mint a fresh
  //     one with a derived sourceId so server-side dedupe collapses
  //     duplicate creates from concurrent supervisors.
  //   • Re-key task-template events from
  //     task-template:<id>:<sourceDate> → task-template:<id>:<destDate>
  //     so a copied row reuses the same template event the 9C.12 flow
  //     would have created for a fresh assignment on that day.
  //   • Equipment copy is opt-in and uses the same dedupe-aware POST +
  //     PATCH dance Copy Yesterday already validated.
  //   • Overwrite uses the existing unlinkReservationsFor +
  //     deleteCrewAssignment safety pair, so destination equipment
  //     surfaces back to the task header instead of being orphaned.
  //   • notesEs is NEVER copied across — even if "Copy notes" is on,
  //     only the English notes carry. The worker's race-safe
  //     notes_es=NULL guard (9C.5c3) plus the destination row's blank
  //     Spanish lets the cron sweep refill the right translation.
  function openCopyModal() {
    setCopySourceDate(shiftDate(selectedDate, -1))
    setCopyOptions(prev => ({ ...prev, overwriteExisting: false }))
    setCopyModalOpen(true)
  }

  // Derive a stable destination sourceId. Reusing task-template:<id>
  // keys means a freshly assigned task on destDate (via the dropdown)
  // and a copied row from sourceDate collapse onto the same event.
  function deriveDestinationSourceId(sourceEvent, destDate) {
    const raw = (sourceEvent.sourceId ?? sourceEvent.metadata?.sourceId ?? '').trim()
    const tmplMatch = raw.match(/^task-template:([^:]+):\d{4}-\d{2}-\d{2}$/)
    if (tmplMatch) return `task-template:${tmplMatch[1]}:${destDate}`
    return `copied-task:${sourceEvent.id}:${destDate}`
  }

  // Find (and reuse) or create a destination calendar_event for the
  // (sourceEvent.title, destDate) pair. Mirrors the find-or-create
  // shape from pickOrCreateEventForTask so a copied row + a freshly
  // dropdown-assigned row never spawn duplicate destination events.
  async function pickOrCreateDestinationEvent(sourceEvent, destDate) {
    const wantedTitle = (sourceEvent.title ?? '').trim().toLowerCase()
    if (!wantedTitle) return null
    const reused = events.find(e =>
      ((e.startDate ?? e.date) === destDate) &&
      ((e.title ?? '').trim().toLowerCase() === wantedTitle) &&
      (e.eventType === (sourceEvent.eventType || 'crew')),
    )
    if (reused) return reused
    return await createCalendarEvent({
      title:        sourceEvent.title,
      startDate:    destDate,
      startTime:    sourceEvent.startTime || null,
      location:     sourceEvent.location  || null,
      description:  sourceEvent.description || null,
      eventType:    sourceEvent.eventType || 'crew',
      sourceModule: 'assignment-board',
      sourceId:     deriveDestinationSourceId(sourceEvent, destDate),
    })
  }

  async function copyAssignmentsFromDate(sourceDate, destinationDate, options) {
    if (!sourceDate || !destinationDate) {
      toast.error('Copy failed: source and destination dates are required.')
      return
    }
    if (sourceDate === destinationDate) {
      toast.info('Source and destination are the same day — nothing to copy.')
      return
    }

    const srcEvents = events.filter(e => (e.startDate ?? e.date) === sourceDate)
    const srcEventIds = new Set(srcEvents.map(e => e.id))
    const srcAssignments = crewAssignments.filter(a =>
      a.status !== 'cancelled' && srcEventIds.has(a.calendarEventId),
    )
    if (srcAssignments.length === 0) {
      toast.info(`No assignments on ${sourceDate} to copy.`)
      return
    }

    // Destination assignment lookup — keyed by employeeId (fallback to
    // employeeName for legacy rows without an id) so we can detect
    // existing destination rows without an extra fetch.
    const destEvents = events.filter(e => (e.startDate ?? e.date) === destinationDate)
    const destEventIds = new Set(destEvents.map(e => e.id))
    const destAssignByEmp = new Map()
    for (const a of crewAssignments) {
      if (a.status === 'cancelled') continue
      if (!destEventIds.has(a.calendarEventId)) continue
      const key = a.employeeId || a.employeeName
      if (key) destAssignByEmp.set(key, a)
    }

    // Confirm before any overwrite. Skipping is the safe default, but
    // a deliberate overwrite without a confirm dialog would be too
    // easy to misfire.
    if (options.overwriteExisting && destAssignByEmp.size > 0) {
      if (!confirm(
        `This will replace ${destAssignByEmp.size} existing assignment${destAssignByEmp.size !== 1 ? 's' : ''} on ${destinationDate}. ` +
        `Equipment will be unlinked and reservations released back to the task. ` +
        `Continue?`,
      )) return
    }

    setBulkBusy('copy')
    let copied = 0, skipped = 0, overwritten = 0, failed = 0
    // Phase E.4 — Capture skipped employee details so the toast can
    // surface the reason ("Jose sick, John off"). Keyed by name so the
    // human-readable message is one short sentence.
    const skippedDetails = []

    for (const oldA of srcAssignments) {
      const oldEvent = srcEvents.find(e => e.id === oldA.calendarEventId)
      if (!oldEvent) { skipped++; continue }

      // Employee match — by id when possible, name as the safety net.
      const empStillThere = oldA.employeeId
        ? employees.find(e => e.id === oldA.employeeId && e.status !== 'inactive')
        : employees.find(e => e.name === oldA.employeeName && e.status !== 'inactive')
      if (!empStillThere) { skipped++; continue }

      // Phase E.4 — Destination-day schedule check. Skip employees who
      // are off / sick / vacation / unscheduled on the destination
      // date. Honors the "no rules at all" fallback so an empty-system
      // course continues to copy everyone.
      const assignable = isEmployeeAssignableForDate(
        empStillThere.id,
        destinationDate,
        weeklySchedules,
        scheduleOverrides,
      )
      if (!assignable.allowed) {
        skipped++
        skippedDetails.push({ name: empStillThere.name, reason: assignable.reason })
        continue
      }

      const empKey      = oldA.employeeId || oldA.employeeName
      const destExisting = destAssignByEmp.get(empKey)
      if (destExisting && !options.overwriteExisting) {
        skipped++
        continue
      }

      try {
        const destEvent = await pickOrCreateDestinationEvent(oldEvent, destinationDate)
        if (!destEvent?.id) { failed++; continue }

        if (destExisting && options.overwriteExisting) {
          await unlinkReservationsFor(destExisting.id)
          await deleteCrewAssignment(destExisting.id)
          overwritten++
        }

        const newA = await createCrewAssignment({
          calendarEventId: destEvent.id,
          employeeId:      oldA.employeeId ?? empStillThere.id,
          employeeName:    oldA.employeeName,
          role:            oldA.role ?? null,
          // Copied rows always start planned — don't carry complete or
          // in-progress state across days.
          status:          ASSIGNMENT_STATUS_DEFAULT,
          // Copy English notes only when the option is on. The Spanish
          // translation field is intentionally omitted — the cron sweep
          // refills it from the new English so the manual-Spanish-wins
          // contract is preserved.
          notes:           options.copyNotes ? (oldA.notes ?? null) : null,
          subJobs:         oldA.subJobs ?? [],
        })

        if (options.copyEquipment) {
          const oldRes = equipmentReservations.filter(r =>
            r.crewAssignmentId === oldA.id
            && r.status !== 'cancelled'
            && r.status !== 'released',
          )
          for (const oldR of oldRes) {
            try {
              const newR = await createEquipmentReservation({
                calendarEventId:  destEvent.id,
                crewAssignmentId: newA.id,
                equipmentId:      oldR.equipmentId ?? null,
                equipmentName:    oldR.equipmentName,
                status:           'reserved',
              })
              if (newR?.id && newR.crewAssignmentId !== newA.id) {
                await patchEquipmentReservation(newR.id, { crewAssignmentId: newA.id })
              }
            } catch {
              // single-row equipment failure shouldn't kill the batch
            }
          }
        }

        copied++
      } catch {
        failed++
      }
    }

    // Single translation sweep after the batch when any English notes
    // were actually copied. The debounce window in
    // scheduleTranslationSweep collapses duplicate triggers if the
    // supervisor copies several days in quick succession.
    if (copied > 0 && options.copyNotes && canTranslate) {
      scheduleTranslationSweep()
    }

    setBulkBusy(null)
    setCopyModalOpen(false)

    const parts = [`Copied ${copied} assignment${copied !== 1 ? 's' : ''} from ${sourceDate} to ${destinationDate}`]
    if (overwritten > 0) parts.push(`${overwritten} overwritten`)
    if (skipped > 0) {
      // Phase E.4 — When skips include schedule reasons (off/sick/
      // vacation/unscheduled), surface the names + reasons so the
      // supervisor sees WHY the copy left someone behind. Anonymous
      // skips (no destination event, existing assignment, etc.) just
      // count toward the total without a name list.
      if (skippedDetails.length > 0) {
        // Phase E.4 — Truncate to first 3 names + "+N more" so a
        // morning with the whole crew out (e.g. snow day) doesn't
        // produce a wall-of-text toast.
        const SHOW = 3
        const detailParts = skippedDetails.slice(0, SHOW).map(d => `${d.name} ${d.reason}`)
        const remaining = skippedDetails.length - SHOW
        if (remaining > 0) detailParts.push(`+${remaining} more`)
        parts.push(`${skipped} skipped (${detailParts.join(', ')})`)
      } else {
        parts.push(`${skipped} skipped`)
      }
    }
    if (failed > 0)      parts.push(`${failed} failed`)
    toast.success(parts.join(' · '))
  }

  // ── Translate Now (Phase 9C.5d) ──────────────────────────────────────
  // Fires the same sweep the */30 cron runs, on demand. Refreshes the
  // three crew-visible content stores after success so the new
  // `*_es` values land in client state immediately (no 60s wait).
  // The button is hidden when can('canSystemSettings') is false, AND
  // the server enforces canSystemSettings independently; both layers
  // must hold.
  async function handleTranslateNow() {
    if (translating) return
    setTranslating(true)
    try {
      const { summary } = await runTranslationSweep()
      if (summary?.skipped) {
        if (summary.reason === 'no-employee-needs-translation') {
          toast.info("No employee on today's board needs Spanish translation.")
        } else if (summary.reason === 'provider-none-killswitch') {
          toast.info('Auto-translation is currently disabled.')
        } else {
          toast.info(`Translation skipped: ${summary.reason}`)
        }
        return
      }
      const asnT  = summary?.assignments?.translated ?? 0
      const noteT = summary?.dailyNotes?.translated  ?? 0
      const alrT  = summary?.alerts?.translated      ?? 0
      const total = asnT + noteT + alrT
      if (total === 0) {
        toast.info('All translations are up to date.')
        return
      }
      toast.success(
        `Translation complete: ${asnT} assignments, ${noteT} daily notes, ${alrT} alerts updated.`,
      )
      // Pull the freshly-written *_es values into client state so the
      // DAB Spanish inputs and any open admin views pick up the new
      // translations without a polling round-trip. Best-effort — a
      // failed refresh leaves the next polling cycle to recover.
      await Promise.allSettled([
        refreshAssignmentsData(),
        refreshOperationsNotesData(),
        refreshAlertsData(),
      ])
    } catch (err) {
      if (err?.status === 401) {
        toast.error('Sign in required.')
      } else if (err?.status === 403) {
        toast.error("You don't have permission to run translations.")
      } else {
        toast.error('Translation failed. Try again.')
      }
    } finally {
      setTranslating(false)
    }
  }

  // ── Regenerate Spanish for one assignment (Phase 9C.7) ───────────────
  // Clears the row's notes_es, then fires the same sweep the cron and
  // the global "Translate Now" button use. The race-safe `WHERE
  // notes_es IS NULL` guard in the sweep then lets the worker write
  // a fresh translation for this row. Other blank rows on today's
  // board will translate too — the sweep is intentionally batch-
  // oriented.
  //
  // Safety: if the row already has a non-empty Spanish value (manual
  // or previously auto-generated), confirm before clobbering. Manual
  // authoring via 9C.5b2 still wins for every other path — only an
  // explicit click on this button overwrites it.
  async function handleRegenerateSpanish(assignment) {
    if (!assignment?.id) return
    if (regeneratingId !== null || translating) return
    const englishTrim = (assignment.notes ?? '').trim()
    if (!englishTrim) {
      toast.info('Add an English note before regenerating Spanish.')
      return
    }
    const hasSpanish = Boolean((assignment.notesEs ?? '').trim())
    if (hasSpanish && !window.confirm('Replace this Spanish note with a new auto-translation?')) {
      return
    }
    setRegeneratingId(assignment.id)
    try {
      // Step 1 — clear the cached Spanish so the sweep's `WHERE
      // notes_es IS NULL` guard picks the row up. Bypass the
      // notesEsDraft buffer by going straight to the store.
      await patchCrewAssignment(assignment.id, { notesEs: '' })

      // Step 2 — fire the sweep. This is the same call the global
      // Translate Now button makes; it batches all eligible blank
      // rows for today.
      const { summary } = await runTranslationSweep()

      // Step 3 — refresh assignments so the new notesEs lands in
      // client state without waiting for the next polling tick.
      await refreshAssignmentsData()

      // Optional info toast — when the sweep ran but translated 0
      // rows (provider failure, kill switch flipped between clicks,
      // employee no longer needs Spanish), surface that to the user
      // so they don't keep clicking expecting fresh text.
      if (summary?.assignments?.translated > 0) {
        toast.success('Spanish translation regenerated.')
      } else if (summary?.skipped) {
        // Most likely reason in this flow: the employee toggle was
        // turned off between the click and the call. Re-surface the
        // sweep's reason so the user knows why nothing translated.
        toast.info(summary.reason === 'no-employee-needs-translation'
          ? "No employee on today's board needs Spanish translation."
          : `Translation skipped: ${summary.reason}`)
      } else {
        toast.info('No new Spanish translation was generated.')
      }
    } catch (err) {
      if (err?.status === 401) {
        toast.error('Sign in required.')
      } else if (err?.status === 403) {
        toast.error("You don't have permission to regenerate translations.")
      } else {
        toast.error(`Regenerate failed: ${err?.message ?? 'Try again.'}`)
      }
    } finally {
      setRegeneratingId(null)
    }
  }

  // ── Feedback capture (Phase 9C.18) ────────────────────────────────────
  // User-facing Type → server `category` column. The server allowlist
  // doesn't include "translation" or "missing-feature" categories, so
  // those bucket to "workflow" and the full original label rides along
  // in the JSON context blob (which the Settings review surface
  // already renders as-is).
  const FEEDBACK_TYPE_TO_CATEGORY = {
    'bug':              'bug',
    'confusing':        'confusing',
    'missing-feature':  'workflow',
    'translation':      'workflow',
    'display-board':    'display-board',
    'other':            'workflow',
  }

  function openFeedbackModal() {
    setFeedbackType('bug')
    setFeedbackArea('daily-assignment-board')
    setFeedbackMessage('')
    setFeedbackOpen(true)
  }

  async function handleFeedbackSubmit() {
    const trimmed = feedbackMessage.trim()
    if (!trimmed) {
      toast.info('Add a short note before sending feedback.')
      return
    }
    setFeedbackBusy(true)
    try {
      // Wrap auto-collected context as JSON so a downstream review
      // surface can pretty-print it. The server's `context` column is
      // free-text — it doesn't parse this.
      const context = JSON.stringify({
        source:        'daily-assignment-board',
        type:          feedbackType,
        area:          feedbackArea,
        selectedDate,
        route:         typeof window !== 'undefined' ? window.location.pathname : null,
        userAgent:     typeof navigator !== 'undefined' ? navigator.userAgent : null,
        timestamp:     new Date().toISOString(),
        actor: {
          name: user?.name  ?? null,
          role: user?.role  ?? null,
          email: user?.email ?? null,
        },
        boardSummary: {
          selectedDate,
          assignedEmployees:    summary.assigned,
          unassignedEmployees:  summary.unassigned,
          activeTemplates:      activeTaskTemplates.length,
          dayEvents:            dayEvents.length,
        },
      })
      await createFeedback({
        category: FEEDBACK_TYPE_TO_CATEGORY[feedbackType] ?? 'workflow',
        note:     trimmed,
        context,
      })
      toast.success('Feedback saved. Thanks.')
      setFeedbackOpen(false)
      setFeedbackMessage('')
    } catch (err) {
      toast.error(`Feedback save failed: ${err.message}`)
    } finally {
      setFeedbackBusy(false)
    }
  }

  // ── Clear Day ─────────────────────────────────────────────────────────
  async function handleClearDay() {
    if (!confirm(`Clear all assignments for ${prettyDate(selectedDate)}?`)) return
    setBulkBusy('clear')
    try {
      const todayAssignmentRows = crewAssignments.filter(a =>
        a.status !== 'cancelled' && dayEventIds.has(a.calendarEventId),
      )
      let cleared = 0
      for (const a of todayAssignmentRows) {
        try {
          await unlinkReservationsFor(a.id)
          await deleteCrewAssignment(a.id)
          cleared += 1
        } catch {
          // continue past individual failures
        }
      }
      toast.success(
        `Cleared ${cleared} assignment${cleared !== 1 ? 's' : ''} for ${prettyDate(selectedDate)}`,
      )
    } finally {
      setBulkBusy(null)
    }
  }

  async function handlePostToDisplayBoard() {
    if (!canEditAssignments) {
      toast.error('You do not have permission to post assignments.')
      return
    }
    if (dayJobCount === 0) {
      toast.info('Add at least one job before posting the day.')
      return
    }

    setPostingBoard(true)
    try {
      const saved = await postAssignmentBoard(selectedDate, courseId)
      setPublicationResult({ key: publicationKey, publication: saved })
      toast.success(`Posted ${dayJobCount} job${dayJobCount === 1 ? '' : 's'} to the Display Board`)
    } catch (error) {
      toast.error(`Post failed: ${error.message}`)
    } finally {
      setPostingBoard(false)
    }
  }

  // Phase DAB.10b — Multi-job state + handlers.
  //
  // addingJobForEmpId: which employee currently has the "+ Add Job"
  // task picker visible. null = no picker open. Only one picker at
  // a time keeps the chrome simple.
  const [addingJobForEmpId, setAddingJobForEmpId] = useState(null)

  function openAddJobPicker(emp) {
    setAddingJobForEmpId(emp.id)
  }
  function closeAddJobPicker() {
    setAddingJobForEmpId(null)
  }

  // Add an additional job for an employee. Uses the existing
  // pickOrCreateEventForTask + createCrewAssignment helpers — the
  // DAB.10a worker accepts body.jobOrder and dedupes on the triple
  // key. Job order = current primary + additional count (so a 2nd
  // job goes at job_order=1, 3rd at job_order=2, etc.).
  //
  // Notes are seeded from the template default, matching primary-row
  // behavior. Translation sweep fires if English notes were written.
  async function handleAddAdditionalJob(emp, templateId) {
    if (!templateId) {
      closeAddJobPicker()
      return
    }
    const template = activeTaskTemplates.find(t => t.id === templateId)
    if (!template) {
      toast.error('Add Job failed: template not found')
      return
    }
    setBusyEmpId(emp.id)
    try {
      const event = await pickOrCreateEventForTask(template, selectedDate)
      if (!event?.id) {
        toast.error('Add Job failed: no event id returned')
        return
      }
      // Existing jobs for this employee on selectedDate. The next
      // job_order is the count (primary=0, 1st-additional=1, ...).
      const existingJobs = assignmentsByEmpId.get(emp.id)
        ?? assignmentsByEmpId.get(emp.name)
        ?? []
      const nextOrder = existingJobs.length

      // Prevent duplicate (employee, event, jobOrder) — refuse to add
      // a second job that points to the same event the employee is
      // already on. The DAB.10a unique index would 409 anyway; this
      // is just a cleaner client-side guard.
      if (existingJobs.some(j => j.calendarEventId === event.id)) {
        toast.info(`${emp.name} is already assigned to ${template.name}.`)
        closeAddJobPicker()
        return
      }

      const defaultNotes = (template.defaultNotes ?? '').trim()
      await createCrewAssignment({
        calendarEventId: event.id,
        employeeId:      emp.id,
        employeeName:    emp.name,
        role:            emp.role ?? null,
        status:          ASSIGNMENT_STATUS_DEFAULT,
        notes:           defaultNotes || null,
        jobOrder:        nextOrder,
      })
      if (defaultNotes && canTranslate) {
        scheduleTranslationSweep()
      }
      toast.success(`${emp.name} → +${template.name}`)
      closeAddJobPicker()
    } catch (err) {
      toast.error(`Add Job failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  // Remove a single additional job. Same delete path as the primary
  // clear — unlinks reservations + deletes the crew_assignments row.
  // The remaining jobs keep their job_order values (gaps are fine;
  // the array sort by jobOrder ASC still renders correctly). On next
  // save via bulkReplaceEmployeeDay the orders will be recompacted
  // to 0..N-1.
  async function handleRemoveAdditionalJob(emp, assignment) {
    setBusyEmpId(emp.id)
    try {
      await unlinkReservationsFor(assignment.id)
      await deleteCrewAssignment(assignment.id)
      toast.success(`Removed ${emp.name}'s additional job.`)
    } catch (err) {
      toast.error(`Remove failed: ${err.message}`)
    } finally {
      setBusyEmpId(null)
    }
  }

  function openEquipmentModalFor(emp, targetAssignment = null) {
    const assignment = targetAssignment ?? assignmentByEmpId.get(emp.id) ?? assignmentByEmpId.get(emp.name)
    if (!assignment) {
      toast.info('Pick a task first — equipment links to a specific task.')
      return
    }
    setModalEmpId(emp.id)
    setModalAssignmentId(assignment.id)
  }

  const modalEmployee   = dayEmployees.find(e => e.id === modalEmpId) ?? null
  const modalAssignment = modalAssignmentId
    ? crewAssignments.find(a => a.id === modalAssignmentId)
    : null
  const modalEvent = modalAssignment
    ? dayEvents.find(ev => ev.id === modalAssignment.calendarEventId)
    : null

  // ── Render ────────────────────────────────────────────────────────────
  const isToday = selectedDate === TODAY_ISO()

  return (
    <section className={styles.section}>

      <div className={styles.weekCalendar} aria-label="Current assignment week">
        {assignmentWeek.map(day => {
          const isSelectedDay = day.date === selectedDate
          const isCurrentDay = day.date === TODAY_ISO()
          return (
            <button
              key={day.date}
              type="button"
              className={styles.weekDay}
              data-selected={isSelectedDay || undefined}
              data-today={isCurrentDay || undefined}
              onClick={() => setSelectedDate(day.date)}
              aria-pressed={isSelectedDay}
              aria-label={`${day.label}, ${shortWeekDate(day.date)}: ${day.tasks.length} assigned task${day.tasks.length === 1 ? '' : 's'}`}
            >
              <span className={styles.weekDayHeader}>
                <span className={styles.weekDayName}>{day.label}</span>
                <span className={styles.weekDayDate}>{shortWeekDate(day.date)}</span>
              </span>
              <span className={styles.weekDayTasks}>
                {day.tasks.length > 0 ? day.tasks.map(task => (
                  <span
                    key={task.id}
                    className={styles.weekTask}
                    data-status={task.status}
                    title={`${task.employee}: ${task.title} (${ASSIGNMENT_STATUS_LABELS[task.status]})`}
                  >
                    <span className={styles.weekTaskTitle}>{task.title}</span>
                    <span className={styles.weekTaskEmployee}>{task.employee}</span>
                  </span>
                )) : (
                  <span className={styles.weekDayEmpty}>No tasks</span>
                )}
              </span>
            </button>
          )
        })}
      </div>

      <header className={styles.sectionHeader}>
        <div className={styles.headerLeft}>
          <h3 className={styles.sectionTitle}>Daily Assignment Board</h3>
          <p className={styles.sectionHint}>
            Employee-first morning workflow · {prettyDate(selectedDate)}
          </p>
          <p
            className={styles.publicationState}
            data-posted={assignmentPublication?.posted ? 'true' : 'false'}
            aria-live="polite"
          >
            {publicationLoading
              ? 'Checking Display Board status...'
              : assignmentPublication?.posted
                ? `Posted - all ${dayJobCount} job${dayJobCount === 1 ? '' : 's'} are visible on the Display Board`
                : 'Draft - the Display Board shows first jobs only until you post'}
          </p>
        </div>
        <div className={styles.dateNav}>
          <div className={styles.dayCalendarStrip} aria-label={`Events for ${selectedDate}`}>
            <span className={styles.dayCalendarLabel}>Events</span>
            {visibleCalendarEvents.length > 0 ? (
              <div className={styles.dayCalendarEvents}>
                {visibleCalendarEvents.map(event => {
                  const time = eventTimeLabel(event)
                  return (
                    <span
                      key={event.id}
                      className={styles.dayCalendarEvent}
                      data-kind={calendarEventCategory(event)}
                      title={[
                        eventTypeLabel(event),
                        event.title,
                        time,
                        event.location,
                      ].filter(Boolean).join(' - ')}
                    >
                      <span className={styles.dayCalendarEventType}>{eventTypeLabel(event)}</span>
                      <span className={styles.dayCalendarEventTitle}>{event.title}</span>
                      {time && <span className={styles.dayCalendarEventTime}>{time}</span>}
                    </span>
                  )
                })}
                {hiddenCalendarEventCount > 0 && (
                  <span className={styles.dayCalendarMore}>+{hiddenCalendarEventCount}</span>
                )}
              </div>
            ) : (
              <span className={styles.dayCalendarEmpty}>No events</span>
            )}
          </div>
          <button
            type="button"
            className={styles.dateNavBtn}
            onClick={() => setSelectedDate(shiftDate(selectedDate, -1))}
            aria-label="Previous day"
          >‹</button>
          <input
            type="date"
            className={styles.dateNavPicker}
            value={selectedDate}
            onChange={e => {
              if (e.target.value) setSelectedDate(e.target.value)
            }}
            aria-label="Select assignment board date"
          />
          <button
            type="button"
            className={styles.dateNavBtn}
            onClick={() => setSelectedDate(shiftDate(selectedDate, 1))}
            aria-label="Next day"
          >›</button>
          {!isToday && (
            <button
              type="button"
              className={styles.todayBtn}
              onClick={() => setSelectedDate(TODAY_ISO())}
              title="Jump back to today's board"
            >Today</button>
          )}
          <button
            type="button"
            className={styles.tasksBtn}
            onClick={() => setTasksModalOpen(true)}
            title="Open the Task Library — add, rename, or archive the reusable tasks that appear in each operator's dropdown"
          >
            Tasks ({activeTaskTemplates.length})
          </button>
          {canTranslate && (
            <button
              type="button"
              className={styles.tasksBtn}
              data-variant="translate"
              onClick={handleTranslateNow}
              disabled={translating || bulkBusy !== null}
              title="Translate this day's English notes to Spanish for opted-in crew. Safe to run as often as you like — only blank Spanish fields are refilled."
            >
              {translating ? 'Translating…' : 'Translate Now'}
            </button>
          )}
          <button
            type="button"
            className={styles.tasksBtn}
            data-variant="copy"
            onClick={handleCopyYesterday}
            disabled={bulkBusy !== null}
            title="One-click copy of yesterday's operator → task pairings (with notes + equipment) into the selected day. Existing assignments on the selected day are kept."
          >
            {bulkBusy === 'copy' ? 'Copying…' : 'Copy Yesterday'}
          </button>
          <button
            type="button"
            className={styles.tasksBtn}
            data-variant="copy-from"
            onClick={openCopyModal}
            disabled={bulkBusy !== null}
            title="Pick any past date and copy its assignments into the selected day. You can choose whether notes and equipment carry, and how to handle existing rows."
          >
            Copy From Date…
          </button>
          <button
            type="button"
            className={styles.tasksBtn}
            data-variant="post"
            onClick={handlePostToDisplayBoard}
            disabled={postingBoard || publicationLoading || bulkBusy !== null || dayJobCount === 0 || !canEditAssignments || assignmentPublication?.posted}
            title={assignmentPublication?.posted
              ? 'Every job for this date is visible on the Display Board.'
              : 'Reveal every job for this date on the Display Board.'}
          >
            {postingBoard
              ? 'Posting...'
              : assignmentPublication?.posted
                ? 'Posted'
                : 'Post'}
          </button>
          <button
            type="button"
            className={styles.tasksBtn}
            data-variant="clear"
            onClick={handleClearDay}
            disabled={bulkBusy !== null}
            title="Remove every operator assignment for the selected day. Tasks and equipment stay; only the operator-to-task pairings clear."
          >
            {bulkBusy === 'clear' ? 'Clearing…' : 'Clear Day'}
          </button>
          <button
            type="button"
            className={styles.tasksBtn}
            data-variant="feedback"
            onClick={openFeedbackModal}
            title="Report a bug, confusing UX, missing feature, or other workflow friction. Saved to the pilot feedback log for triage."
            aria-label="Report workflow issue or feedback"
          >
            Feedback
          </button>
        </div>
      </header>

      {/* Phase 8A.3b — schedule notice, summary chips, and quick-assign
          category strip are hidden on Crosswinds to declutter the board.
          Other courses keep the full Phase 11/12 surface. */}
      {!isCrosswinds && (usingScheduleFallback ? (
        <div className={styles.scheduleNotice}>
          <strong>Using active employee fallback —</strong> no schedules
          configured. Add weekly shifts in
          <strong> Employee Management &gt; Schedule</strong> to drive
          this board from real scheduled crew.
        </div>
      ) : (
        <div className={styles.scheduleNoticeOk}>
          <strong>Crew roster:</strong> {availabilitySummary.scheduled} scheduled
          {availabilitySummary.away > 0 ? ` · ${availabilitySummary.away} away` : ''} for{' '}
          {prettyDate(selectedDate)}. Edit shifts in
          <strong> Employee Management &gt; Schedule</strong>.
        </div>
      ))}

      {/* Summary chips (Phase 12) — hidden on Crosswinds (Phase 8A.3b). */}
      {!isCrosswinds && (
        <div className={styles.summaryRow}>
          <div className={styles.summaryChip} data-tone="info">
            <span className={styles.summaryChipNum}>{summary.assigned}</span>
            <span className={styles.summaryChipLabel}>Assigned</span>
          </div>
          <div className={styles.summaryChip} data-tone={summary.unassigned > 0 ? 'warn' : 'ok'}>
            <span className={styles.summaryChipNum}>{summary.unassigned}</span>
            <span className={styles.summaryChipLabel}>Unassigned</span>
          </div>
          <div className={styles.summaryChip} data-tone="info">
            <span className={styles.summaryChipNum}>{summary.linkedEquipment}</span>
            <span className={styles.summaryChipLabel}>Equipment Linked</span>
          </div>
          <div className={styles.summaryChip} data-tone={summary.openTasks > 0 ? 'warn' : 'ok'}>
            <span className={styles.summaryChipNum}>{summary.openTasks}</span>
            <span className={styles.summaryChipLabel}>Open Tasks</span>
          </div>
        </div>
      )}

      {/* Phase 9C.11 — Legacy Phase 12 quick-assign category strip
          removed. It filtered the per-row dropdown by event_type /
          title keyword over per-day calendar_events; now that the
          dropdown reads from active task_templates the supervisor
          curates the list directly in the Task Library modal. */}

      {activeTaskTemplates.length === 0 && (
        <p className={styles.empty}>
          No active task templates yet. Click <strong>Tasks</strong> above to add tasks to your library.
        </p>
      )}

      {/* Phase 9C.17 — Fresh-day hint. When the supervisor has employees
          and templates but nobody is yet assigned for selectedDate,
          surface the available recovery paths so a clean board doesn't
          feel like a dead-end. Sits above the table so it's the first
          thing they read on landing. Hidden once any row is assigned. */}
      {activeTaskTemplates.length > 0
        && dayEmployees.length > 0
        && summary.assigned === 0
        && bulkBusy === null && (
        <p className={styles.emptyHint}>
          No assignments for {prettyDate(selectedDate)} yet. Use{' '}
          <strong>Copy Yesterday</strong> to bring forward yesterday's pairings,{' '}
          <strong>Copy From Date…</strong> to pull from any past day, or pick a task
          for each operator from the dropdowns below.
        </p>
      )}

      {dayEmployees.length === 0 ? (
        <p className={styles.empty}>
          No active employees in the roster. Hire someone in
          Employee Management to start assigning.
        </p>
      ) : (
        <table className={styles.assignTable} data-crosswinds={isCrosswinds ? 'true' : 'false'}>
          <thead>
            <tr>
              <th>Operator{attendance.error && <div role="alert">Attendance could not be loaded or saved.</div>}</th>
              <th>Role</th>
              <th>Availability</th>
              <th>Task</th>
              <th>Equipment</th>
              <th aria-label="Open equipment picker" />
              {isCrosswinds && <th>Notes</th>}
              {isCrosswinds && <th>Status</th>}
            </tr>
          </thead>
          <tbody>
            {dayEmployees.map(emp => {
              const assignment = assignmentByEmpId.get(emp.id) ?? assignmentByEmpId.get(emp.name)
              const linkedRes  = assignment ? (reservationsByAssignment.get(assignment.id) ?? []) : []
              const rowState   = !assignment
                                 ? 'unassigned'
                                 : (linkedRes.length > 0 ? 'equipped' : 'assigned')
              const equipLabel = assignment
                ? (linkedRes.length > 0 ? `Equipment (${linkedRes.length})` : 'Equipment')
                : 'Pick task first'
              // Phase DAB.10b — Additional jobs for this employee (jobs[1..N]).
              // Empty array → no extra rows rendered. The "+ Add Job"
              // affordance below the primary row reveals an inline task
              // picker that creates the next ordered crew_assignments row
              // via createCrewAssignment({ jobOrder: existing.length }).
              const additionalJobs = additionalJobsByEmpId.get(emp.id)
                ?? additionalJobsByEmpId.get(emp.name)
                ?? []
              const availabilityStatus = availabilityByEmpId.get(emp.id) ?? 'scheduled'
              const isAvailable = availabilityStatus === 'scheduled'
              const colSpan = isCrosswinds ? 8 : 6
              const lateEntry = attendance.rows?.find(row => row.employeeId === emp.id && row.status === 'late')
              // If an employee is marked away after work was assigned,
              // keep the assignment visible and flag the mismatch so a
              // supervisor can clear it intentionally. Away employees
              // without assignments still remain visible in the roster.
              const conflictReason = conflictByEmpId.get(emp.id)
              const conflictLabel  = conflictReason && assignment ? ({
                off:         'Scheduled off today',
                sick:        'Sick today',
                vacation:    'Vacation today',
              })[conflictReason] : null
              return (
                <Fragment key={emp.id}>
                <tr
                  data-busy={busyEmpId === emp.id ? 'true' : undefined}
                  data-state={rowState}
                  data-availability={availabilityStatus}
                  data-conflict={conflictLabel ? conflictReason : undefined}
                >
                  <td className={styles.cellName}>
                    {emp.name}
                    {canEditAssignments && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: 8 }}>
                      {[['late', 'Late'], ['call_out', 'Call Out']].map(([status, label]) => (
                      <label key={status} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 44 }}>
                        <input
                          type="checkbox"
                          aria-label={`${label}: ${emp.name}`}
                          checked={attendance.rows?.some(row => row.employeeId === emp.id && row.status === status) ?? false}
                          disabled={!attendance.rows || !!attendance.pending}
                          onChange={event => attendance.toggle(emp.id, status, event.target.checked)}
                        />
                        {label}
                      </label>
                      ))}
                        <form
                          style={{ flexBasis: '100%' }}
                          key={`${selectedDate}:${courseId}:${lateEntry?.status ?? ''}:${lateEntry?.arrivalTime ?? ''}`}
                          onSubmit={event => {
                            event.preventDefault()
                            if (!lateEntry || attendance.pending) return
                            const arrivalTime = new FormData(event.currentTarget).get('arrivalTime')
                            attendance.toggle(emp.id, 'late', true, arrivalTime)
                          }}
                        >
                          <label>
                            Arrival time{' '}
                            <input name="arrivalTime" type="time" required defaultValue={lateEntry?.arrivalTime ?? ''}
                              aria-label={`Arrival time for ${emp.name}`} disabled={!lateEntry || !!attendance.pending} />
                          </label>{' '}
                          <button type="submit" disabled={!lateEntry || !!attendance.pending}>Save time</button>
                        </form>
                      </div>
                    )}
                    {conflictLabel && (
                      <span
                        className={styles.conflictPill}
                        data-conflict={conflictReason}
                        title={`${emp.name} has an assignment but is marked ${conflictReason} for ${selectedDate}. Clear the assignment to resolve.`}
                      >
                        {conflictLabel}
                      </span>
                    )}
                  </td>
                  <td className={styles.cellRole}>
                    {(() => {
                      const dayRole = scheduleRoleByEmpId.get(emp.id)
                      if (dayRole) {
                        return (
                          <>
                            <span className={styles.dayRolePill}>{dayRole}</span>
                            {emp.role && <span className={styles.cellDept}> · {emp.role}</span>}
                          </>
                        )
                      }
                      return (
                        <>
                          {emp.role || '—'}
                          {emp.department && <span className={styles.cellDept}> · {emp.department}</span>}
                        </>
                      )
                    })()}
                  </td>
                  <td className={styles.availabilityCell}>
                    <select
                      className={styles.availabilitySelect}
                      data-status={availabilityStatus}
                      value={availabilityStatus}
                      onChange={event => handleAvailabilityChange(emp, event.target.value)}
                      disabled={busyEmpId === emp.id || !canEditAssignments}
                      aria-label={`Availability for ${emp.name}`}
                    >
                      {AVAILABILITY_OPTIONS.map(option => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </td>
                  <td className={`${styles.taskCell} ${styles.taskCellStack}`}>
                    {/* Phase 9C.11 — Unified task-library dropdown.
                        Options come from active task_templates on every
                        course. The value resolves back to a template
                        id by case-insensitive title match on the
                        currently linked event; if no match (e.g. the
                        template was renamed or archived after the
                        assignment was created), the select falls
                        through to empty but the assignment row still
                        displays via the linked event's title. */}
                    <select
                      className={styles.taskSelect}
                      value={(() => {
                        if (!assignment) return ''
                        const ev = events.find(e => e.id === assignment.calendarEventId)
                        const t  = (ev?.title ?? '').trim().toLowerCase()
                        return activeTaskTemplates.find(tmpl =>
                          (tmpl.name ?? '').trim().toLowerCase() === t,
                        )?.id ?? ''
                      })()}
                      disabled={!isAvailable || busyEmpId === emp.id || activeTaskTemplates.length === 0}
                      onChange={e => handleQuickTaskChange(emp, e.target.value)}
                    >
                      <option value="">— Unassigned —</option>
                      <TaskOptions groups={groupedActiveTaskTemplates} />
                    </select>
                    {assignment && (isCrosswinds ? (
                      // Phase 9C.2 — Crosswinds clear button: explicit
                      // "Clear" label + clarifying tooltip so shop-floor
                      // staff know this removes only this employee from
                      // the task (it does not delete the task itself).
                      <button
                        type="button"
                        className={`${styles.clearBtn} ${styles.clearBtnLabeled}`}
                        onClick={() => handleClear(emp)}
                        disabled={busyEmpId === emp.id}
                        title="Clear this employee's assignment. The task itself is not deleted."
                        aria-label={`Clear assignment for ${emp.name}`}
                      >Clear</button>
                    ) : (
                      <button
                        type="button"
                        className={styles.clearBtn}
                        onClick={() => handleClear(emp)}
                        disabled={busyEmpId === emp.id}
                        title="Clear task and unlink equipment"
                        aria-label={`Clear task for ${emp.name}`}
                      >×</button>
                    ))}
                    {assignment && (
                      <SubJobsEditor
                        assignment={assignment}
                        groups={groupedActiveTaskTemplates}
                        disabled={!isAvailable || busyEmpId === emp.id || activeTaskTemplates.length === 0}
                        onAdd={templateId => handleAddSubJob(emp, assignment, templateId)}
                        onRemove={subJobId => handleRemoveSubJob(emp, assignment, subJobId)}
                        label={`1st job for ${emp.name}`}
                      />
                    )}
                  </td>
                  <td>
                    {linkedRes.length > 0 ? (
                      <span className={styles.chipRow}>
                        {linkedRes.map(r => (
                          <span
                            key={r.id}
                            className={styles.chip}
                            data-status={r.status}
                            title={`${r.equipmentName} · ${r.status}`}
                          >
                            {r.equipmentName}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span className={styles.chipsEmpty}>—</span>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      className={styles.equipBtn}
                      data-state={rowState}
                      disabled={!assignment || busyEmpId === emp.id}
                      onClick={() => openEquipmentModalFor(emp)}
                      title={assignment ? 'Assign / unassign machines' : 'Pick a task first'}
                    >
                      {equipLabel}
                    </button>
                  </td>
                  {isCrosswinds && (
                    <td className={styles.notesCell}>
                      {assignment ? (
                        <div className={styles.notesStack}>
                          <input
                            type="text"
                            className={styles.notesInput}
                            placeholder="Notes…"
                            value={notesDraft[assignment.id] ?? assignment.notes ?? ''}
                            onChange={e => handleNotesChange(assignment.id, e.target.value)}
                            onBlur={() => handleNotesBlur(assignment)}
                            disabled={busyEmpId === emp.id}
                            aria-label={`Notes for ${emp.name}`}
                          />
                          <input
                            type="text"
                            lang="es"
                            className={styles.notesInputEs}
                            placeholder="Spanish notes…"
                            value={notesEsDraft[assignment.id] ?? assignment.notesEs ?? ''}
                            onChange={e => handleNotesEsChange(assignment.id, e.target.value)}
                            onBlur={() => handleNotesEsBlur(assignment)}
                            disabled={busyEmpId === emp.id}
                            aria-label={`Spanish notes for ${emp.name}`}
                          />
                          {/* Phase 9C.7 — Per-row Regenerate Spanish.
                              Visible only to canSystemSettings (same gate
                              as the global Translate Now button). Disabled
                              when this row is in flight OR the global
                              translate sweep is running. The server
                              endpoint enforces canSystemSettings
                              independently — both layers must hold. */}
                          {canTranslate && (
                            <button
                              type="button"
                              className={styles.notesRegenerateBtn}
                              data-variant="regenerate"
                              onClick={() => handleRegenerateSpanish(assignment)}
                              disabled={
                                regeneratingId === assignment.id
                                || translating
                                || regeneratingId !== null
                                || !(assignment.notes ?? '').trim()
                              }
                              title="Clear and regenerate this Spanish note"
                              aria-label={`Regenerate Spanish notes for ${emp.name}`}
                            >
                              {regeneratingId === assignment.id ? 'Regenerating…' : 'Regenerate'}
                            </button>
                          )}
                          <AssignmentPhotoControl
                            assignment={assignment}
                            employeeName={emp.name}
                            jobLabel="1st Job"
                            uploadedBy={user?.name ?? user?.email ?? null}
                          />
                        </div>
                      ) : (
                        <span className={styles.chipsEmpty}>—</span>
                      )}
                    </td>
                  )}
                  {isCrosswinds && (
                    <td className={styles.statusCell}>
                      {assignment ? (
                        <select
                          className={styles.statusSelect}
                          data-status={normalizeAssignmentStatus(assignment.status)}
                          value={normalizeAssignmentStatus(assignment.status)}
                          onChange={e => handleStatusChange(assignment, e.target.value)}
                          disabled={busyEmpId === emp.id}
                          aria-label={`Status for ${emp.name}`}
                        >
                          {ASSIGNMENT_STATUS_OPTIONS.map(s => (
                            <option key={s} value={s}>{ASSIGNMENT_STATUS_LABELS[s]}</option>
                          ))}
                        </select>
                      ) : (
                        <span className={styles.chipsEmpty}>—</span>
                      )}
                    </td>
                  )}
                </tr>
                {/* Phase DAB.10b — Additional jobs (jobs[1..N]).
                    Each is a compact row showing the task title + a
                    Remove button. Rendered only when populated; single-
                    job employees see no extra rows (morning-workflow
                    muscle memory preserved). */}
                {additionalJobs.map((aj, idx) => {
                  const jobLabel = ORDINAL_LABELS[idx + 1] ?? `Job ${idx + 2}`
                  const linkedAjRes = reservationsByAssignment.get(aj.id) ?? []
                  const ajRowState = linkedAjRes.length > 0 ? 'equipped' : 'assigned'
                  const ajEquipLabel = linkedAjRes.length > 0 ? `Equipment (${linkedAjRes.length})` : 'Equipment'
                  return (
                    <tr
                      key={aj.id}
                      className={styles.dabAdditionalJobRow}
                      data-additional-job="true"
                    >
                      <td className={styles.dabAdditionalJobLabel} colSpan={3}>
                        {jobLabel}
                      </td>
                      <td className={`${styles.taskCell} ${styles.taskCellStack} ${styles.dabAdditionalJobTask}`}>
                        <select
                          className={styles.taskSelect}
                          value={templateIdForAssignment(aj)}
                          disabled={!isAvailable || busyEmpId === emp.id || activeTaskTemplates.length === 0}
                          onChange={e => handleAdditionalTaskChange(emp, aj, e.target.value)}
                          aria-label={`${jobLabel} task for ${emp.name}`}
                        >
                          <option value="">— Unassigned —</option>
                          <TaskOptions groups={groupedActiveTaskTemplates} />
                        </select>
                        <SubJobsEditor
                          assignment={aj}
                          groups={groupedActiveTaskTemplates}
                          disabled={!isAvailable || busyEmpId === emp.id || activeTaskTemplates.length === 0}
                          onAdd={templateId => handleAddSubJob(emp, aj, templateId)}
                          onRemove={subJobId => handleRemoveSubJob(emp, aj, subJobId)}
                          label={`${jobLabel} for ${emp.name}`}
                        />
                      </td>
                      <td>
                        {linkedAjRes.length > 0 ? (
                          <span className={styles.chipRow}>
                            {linkedAjRes.map(r => (
                              <span
                                key={r.id}
                                className={styles.chip}
                                data-status={r.status}
                                title={`${r.equipmentName} · ${r.status}`}
                              >
                                {r.equipmentName}
                              </span>
                            ))}
                          </span>
                        ) : (
                          <span className={styles.chipsEmpty}>—</span>
                        )}
                      </td>
                      <td>
                        <span className={styles.dabAdditionalJobActionStack}>
                          <button
                            type="button"
                            className={styles.equipBtn}
                            data-state={ajRowState}
                            disabled={busyEmpId === emp.id}
                            onClick={() => openEquipmentModalFor(emp, aj)}
                            title="Assign / unassign machines"
                          >
                            {ajEquipLabel}
                          </button>
                          {!isCrosswinds && (
                            <button
                              type="button"
                              className={styles.dabRemoveJobBtn}
                              onClick={() => handleRemoveAdditionalJob(emp, aj)}
                              disabled={busyEmpId === emp.id}
                              aria-label={`Remove ${jobLabel} for ${emp.name}`}
                            >
                              Remove
                            </button>
                          )}
                        </span>
                      </td>
                      {/* Phase DAB.10c — Per-job notes editor. Crosswinds-
                          gated to match the primary row's notesCell. Uses
                          the existing handleNotesChange / handleNotesBlur
                          (already keyed by assignment.id) so editing this
                          row's notes only PATCHes this row's crew_assignment
                          and never touches the primary or any other
                          additional job. Translation sweep + notes_es
                          invalidation are inherited from the existing
                          handler. */}
                      {isCrosswinds && (
                        <td className={styles.dabAdditionalJobNotesCell}>
                          <div className={styles.notesStack}>
                            <input
                              type="text"
                              className={styles.notesInput}
                              placeholder="Notes..."
                              value={notesDraft[aj.id] ?? aj.notes ?? ''}
                              onChange={e => handleNotesChange(aj.id, e.target.value)}
                              onBlur={() => handleNotesBlur(aj)}
                              disabled={busyEmpId === emp.id}
                              aria-label={`Notes for ${emp.name}'s ${jobLabel}`}
                            />
                            <input
                              type="text"
                              lang="es"
                              className={styles.notesInputEs}
                              placeholder="Spanish notes..."
                              value={notesEsDraft[aj.id] ?? aj.notesEs ?? ''}
                              onChange={e => handleNotesEsChange(aj.id, e.target.value)}
                              onBlur={() => handleNotesEsBlur(aj)}
                              disabled={busyEmpId === emp.id}
                              aria-label={`Spanish notes for ${emp.name}'s ${jobLabel}`}
                            />
                            {canTranslate && (
                              <button
                                type="button"
                                className={styles.notesRegenerateBtn}
                                data-variant="regenerate"
                                onClick={() => handleRegenerateSpanish(aj)}
                                disabled={
                                  regeneratingId === aj.id
                                  || translating
                                  || regeneratingId !== null
                                  || !(aj.notes ?? '').trim()
                                }
                                title="Clear and regenerate this Spanish note"
                                aria-label={`Regenerate Spanish notes for ${emp.name}'s ${jobLabel}`}
                              >
                                {regeneratingId === aj.id ? 'Regenerating...' : 'Regenerate'}
                              </button>
                            )}
                            <AssignmentPhotoControl
                              assignment={aj}
                              employeeName={emp.name}
                              jobLabel={jobLabel}
                              uploadedBy={user?.name ?? user?.email ?? null}
                            />
                          </div>
                        </td>
                      )}
                      {/* Non-Crosswinds courses don't render the Notes
                          column on the primary row either; collapse the
                          notes cell to a single colSpan filler so the
                          Remove button stays right-aligned. */}
                      {isCrosswinds && (
                      <td className={styles.dabAdditionalJobActions}>
                        <span className={styles.dabAdditionalJobStatusActions}>
                          <select
                            className={styles.statusSelect}
                            data-status={normalizeAssignmentStatus(aj.status)}
                            value={normalizeAssignmentStatus(aj.status)}
                            onChange={e => handleStatusChange(aj, e.target.value)}
                            disabled={busyEmpId === emp.id}
                            aria-label={`${jobLabel} status for ${emp.name}`}
                          >
                            {ASSIGNMENT_STATUS_OPTIONS.map(s => (
                              <option key={s} value={s}>{ASSIGNMENT_STATUS_LABELS[s]}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className={styles.dabRemoveJobBtn}
                            onClick={() => handleRemoveAdditionalJob(emp, aj)}
                            disabled={busyEmpId === emp.id}
                            aria-label={`Remove ${jobLabel} for ${emp.name}`}
                          >
                            Remove
                          </button>
                        </span>
                      </td>
                      )}
                    </tr>
                  )
                })}
                {/* Phase DAB.10b — "+ Add Job" row. When the picker is
                    open for THIS employee, render an inline task select;
                    otherwise show just the button. Hidden for employees
                    with no primary assignment (assigning a primary is
                    still the existing dropdown in the main row). */}
                {assignment && isAvailable && (
                  <tr className={styles.dabAddJobRow} data-add-job-row="true">
                    <td colSpan={colSpan} className={styles.dabAddJobCell}>
                      {addingJobForEmpId === emp.id ? (
                        <span className={styles.dabAddJobPicker}>
                          <span className={styles.dabAddJobLabel}>Add job:</span>
                          <select
                            className={styles.dabAddJobSelect}
                            autoFocus
                            onChange={e => handleAddAdditionalJob(emp, e.target.value)}
                            aria-label={`Pick additional task for ${emp.name}`}
                          >
                            <option value="">— Pick a task —</option>
                            {groupedActiveTaskTemplates.map(g => (
                              <optgroup key={g.key} label={g.label}>
                                {g.templates.map(t => (
                                  <option key={t.id} value={t.id}>{t.name}</option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                          <button
                            type="button"
                            className={styles.dabAddJobCancel}
                            onClick={closeAddJobPicker}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={styles.dabAddJobBtn}
                          onClick={() => openAddJobPicker(emp)}
                          disabled={busyEmpId === emp.id}
                          aria-label={`Add another job for ${emp.name}`}
                        >
                          + Add Job
                        </button>
                      )}
                    </td>
                  </tr>
                )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      )}

      {modalEmployee && modalAssignment && (
        <EquipmentPickerModal
          employee={modalEmployee}
          assignment={modalAssignment}
          event={modalEvent}
          equipment={equipment}
          reservations={equipmentReservations}
          dayEventIds={dayEventIds}
          onClose={() => {
            setModalEmpId(null)
            setModalAssignmentId(null)
          }}
        />
      )}

      {tasksModalOpen && (
        <TasksManagerModal
          onClose={() => setTasksModalOpen(false)}
        />
      )}

      {copyModalOpen && (
        <CopyAssignmentsModal
          sourceDate={copySourceDate}
          destinationDate={selectedDate}
          options={copyOptions}
          busy={bulkBusy === 'copy'}
          onSourceDateChange={setCopySourceDate}
          onOptionsChange={setCopyOptions}
          onClose={() => setCopyModalOpen(false)}
          onCopy={() => copyAssignmentsFromDate(copySourceDate, selectedDate, copyOptions)}
          // Counts so the modal can show the supervisor what they're
          // about to copy / replace before they confirm.
          sourceCount={crewAssignments.filter(a =>
            a.status !== 'cancelled'
            && events.some(e => e.id === a.calendarEventId && (e.startDate ?? e.date) === copySourceDate)
          ).length}
          destCount={crewAssignments.filter(a =>
            a.status !== 'cancelled'
            && events.some(e => e.id === a.calendarEventId && (e.startDate ?? e.date) === selectedDate)
          ).length}
        />
      )}

      {feedbackOpen && (
        <FeedbackModal
          type={feedbackType}
          area={feedbackArea}
          message={feedbackMessage}
          busy={feedbackBusy}
          onTypeChange={setFeedbackType}
          onAreaChange={setFeedbackArea}
          onMessageChange={setFeedbackMessage}
          onClose={() => setFeedbackOpen(false)}
          onSubmit={handleFeedbackSubmit}
        />
      )}

    </section>
  )
}

/* ── CopyAssignmentsModal (Phase 9C.15) ─────────────────────────────────
 * Compact modal for the supervisor to pick a source date and the per-
 * row copy options. Layout mirrors TasksManagerModal so the modal
 * chrome (overlay / header / footer / btn styles) all reuse the
 * existing CSS module — no new modal stylesheet needed.
 *
 * View-only by design until Copy is clicked. The actual write batch
 * lives in copyAssignmentsFromDate() on the parent, so the modal is
 * purely a parameter picker.
 */
function CopyAssignmentsModal({
  sourceDate,
  destinationDate,
  options,
  busy,
  sourceCount,
  destCount,
  onSourceDateChange,
  onOptionsChange,
  onClose,
  onCopy,
}) {
  function setOption(k, v) {
    onOptionsChange(prev => ({ ...prev, [k]: v }))
  }

  // The "overwrite existing" + "skip existing" pair is intentionally
  // mutually exclusive at the UX level — flipping one off-rails turns
  // the other on so the supervisor's intent is unambiguous before
  // they hit Copy.
  function setSkipExisting(next) {
    onOptionsChange(prev => ({
      ...prev,
      skipExisting:      next,
      overwriteExisting: next ? false : prev.overwriteExisting,
    }))
  }
  function setOverwriteExisting(next) {
    onOptionsChange(prev => ({
      ...prev,
      overwriteExisting: next,
      skipExisting:      next ? false : prev.skipExisting,
    }))
  }

  const sameDay = sourceDate === destinationDate

  return (
    <div className={styles.modalOverlay} role="dialog" aria-label="Copy assignments">
      <div className={styles.modal} onClick={e => e.stopPropagation()} style={{ maxWidth: 520 }}>

        <header className={styles.modalHeader}>
          <div>
            <h2 className={styles.modalTitle}>Copy Assignments</h2>
            <p className={styles.modalSub}>
              Carry operator → task pairings from a chosen date into the selected board day.
            </p>
          </div>
          <button
            type="button"
            className={styles.modalClose}
            onClick={onClose}
            aria-label="Close"
          >×</button>
        </header>

        <div className={styles.copyModalBody}>
          <div className={styles.copyDateRow}>
            <label className={styles.taskFormLabel}>
              <span>Source date</span>
              <input
                type="date"
                className={styles.modalSearchInput}
                value={sourceDate}
                onChange={e => onSourceDateChange(e.target.value)}
                max={destinationDate}
                disabled={busy}
                aria-label="Source date"
              />
            </label>
            <span className={styles.copyArrow} aria-hidden="true">→</span>
            <label className={styles.taskFormLabel}>
              <span>Destination (selected day)</span>
              <input
                type="date"
                className={styles.modalSearchInput}
                value={destinationDate}
                readOnly
                aria-label="Destination date (selected board day, read-only)"
              />
            </label>
          </div>

          <p className={styles.copyCountsLine}>
            {sameDay
              ? <span data-tone="warn">Source and destination are the same day — pick an earlier date.</span>
              : <>
                  <strong>{sourceCount}</strong> assignment{sourceCount !== 1 ? 's' : ''} on source.
                  {destCount > 0 && (
                    <> <strong>{destCount}</strong> already on destination.</>
                  )}
                </>
            }
          </p>

          <fieldset className={styles.copyOptions}>
            <legend>Options</legend>

            <label>
              <input
                type="checkbox"
                checked={options.copyTasks}
                onChange={e => setOption('copyTasks', e.target.checked)}
                disabled={busy}
              />
              <span>Copy task assignments</span>
              <small>The operator → task pairing on each row.</small>
            </label>

            <label>
              <input
                type="checkbox"
                checked={options.copyNotes}
                onChange={e => setOption('copyNotes', e.target.checked)}
                disabled={busy}
              />
              <span>Copy English notes</span>
              <small>Spanish translations are not copied — auto-translate refills them.</small>
            </label>

            <label>
              <input
                type="checkbox"
                checked={options.copyEquipment}
                onChange={e => setOption('copyEquipment', e.target.checked)}
                disabled={busy}
              />
              <span>Copy equipment reservations</span>
              <small>Re-attach the same machines to each operator on the destination day.</small>
            </label>

            <hr />

            <label>
              <input
                type="radio"
                name="copy-conflict"
                checked={!!options.skipExisting}
                onChange={e => setSkipExisting(e.target.checked)}
                disabled={busy}
              />
              <span>Skip employees who already have an assignment (recommended)</span>
              <small>Any operator who already has a task on the selected day is left alone. Only unassigned operators receive a copied row.</small>
            </label>

            <label
              className={options.overwriteExisting ? styles.copyOptionDanger : undefined}
              data-overwrite-active={options.overwriteExisting ? 'true' : undefined}
            >
              <input
                type="radio"
                name="copy-conflict"
                checked={!!options.overwriteExisting}
                onChange={e => setOverwriteExisting(e.target.checked)}
                disabled={busy}
              />
              <span data-tone="warn">⚠ Overwrite existing destination assignments</span>
              <small>
                Every existing operator on the selected day will be replaced with the source row.
                Equipment is unlinked and released back to the task first. A final confirm dialog appears before anything is replaced.
              </small>
            </label>
          </fieldset>
        </div>

        <footer className={styles.modalFooter}>
          <button
            type="button"
            className={styles.btnSecondary}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.btnPrimary}
            onClick={onCopy}
            disabled={busy || sameDay || sourceCount === 0}
            title={
              sameDay     ? 'Source and destination are the same day.'
            : sourceCount === 0 ? 'No assignments to copy from the source date.'
            : 'Copy the selected source-day assignments into the destination day.'}
          >
            {busy ? 'Copying…' : 'Copy'}
          </button>
        </footer>
      </div>
    </div>
  )
}

/* ── FeedbackModal (Phase 9C.18) ────────────────────────────────────────
 * Lightweight friction-capture surface for the morning workflow. Reuses
 * the Phase 31 pilot_feedback table via the existing createFeedback
 * helper; the parent component handles the actual POST + payload shape
 * + context auto-collection. This component is a parameter picker only.
 *
 * Type dropdown drives the server `category` column (via the parent's
 * FEEDBACK_TYPE_TO_CATEGORY map). Area is captured in the JSON context
 * blob so a future settings-side review pane can group by surface.
 * Both lists are intentionally short — too many options dilute signal
 * and slow the supervisor down.
 *
 * View-only by default. Submit gates on a non-empty trimmed message
 * AND !busy so a double-click can't fire two POSTs. */
const FEEDBACK_TYPE_OPTS = [
  { value: 'bug',             label: 'Bug' },
  { value: 'confusing',       label: 'Confusing UX' },
  { value: 'missing-feature', label: 'Missing feature' },
  { value: 'translation',     label: 'Translation issue' },
  { value: 'display-board',   label: 'Kiosk / display issue' },
  { value: 'other',           label: 'Other' },
]
const FEEDBACK_AREA_OPTS = [
  { value: 'daily-assignment-board', label: 'Daily Assignment Board' },
  { value: 'task-library',           label: 'Task Library' },
  { value: 'copy-from-date',         label: 'Copy From Date' },
  { value: 'translation',            label: 'Translation' },
  { value: 'kiosk-display-board',    label: 'Kiosk Display Board' },
  { value: 'employee-schedule',      label: 'Employee schedule / roster' },
  { value: 'equipment',              label: 'Equipment' },
  { value: 'other',                  label: 'Other' },
]

function FeedbackModal({
  type,
  area,
  message,
  busy,
  onTypeChange,
  onAreaChange,
  onMessageChange,
  onClose,
  onSubmit,
}) {
  const canSubmit = !busy && message.trim().length > 0

  return (
    <div className={styles.modalOverlay} role="dialog" aria-label="Report workflow issue">
      <div className={styles.modal} onClick={e => e.stopPropagation()} style={{ maxWidth: 480 }}>

        <header className={styles.modalHeader}>
          <div>
            <h2 className={styles.modalTitle}>Report Workflow Issue</h2>
            <p className={styles.modalSub}>
              Quick capture for friction we should fix. Goes to the pilot feedback log.
            </p>
          </div>
          <button
            type="button"
            className={styles.modalClose}
            onClick={onClose}
            aria-label="Close"
          >×</button>
        </header>

        <div className={styles.feedbackModalBody}>
          <label className={styles.taskFormLabel}>
            <span>Type</span>
            <select
              className={styles.modalSearchInput}
              value={type}
              onChange={e => onTypeChange(e.target.value)}
              disabled={busy}
              aria-label="Feedback type"
            >
              {FEEDBACK_TYPE_OPTS.map(o => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>

          <label className={styles.taskFormLabel}>
            <span>Area</span>
            <select
              className={styles.modalSearchInput}
              value={area}
              onChange={e => onAreaChange(e.target.value)}
              disabled={busy}
              aria-label="Feedback area"
            >
              {FEEDBACK_AREA_OPTS.map(o => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>

          <label className={styles.taskFormLabelWide}>
            <span>What happened?</span>
            <textarea
              className={styles.modalSearchInput}
              rows={5}
              value={message}
              onChange={e => onMessageChange(e.target.value)}
              placeholder="What happened? What did you expect?"
              disabled={busy}
              style={{ resize: 'vertical', minHeight: 90, fontFamily: 'inherit' }}
              autoFocus
              aria-label="Feedback message"
            />
          </label>

          <p className={styles.feedbackContextLine}>
            We'll also save the selected date, current route, and a quick board snapshot to help us reproduce.
          </p>
        </div>

        <footer className={styles.modalFooter}>
          <button
            type="button"
            className={styles.btnSecondary}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.btnPrimary}
            onClick={onSubmit}
            disabled={!canSubmit}
            title={canSubmit ? 'Send to the pilot feedback log' : 'Add a short note before sending'}
          >
            {busy ? 'Sending…' : 'Send feedback'}
          </button>
        </footer>
      </div>
    </div>
  )
}
