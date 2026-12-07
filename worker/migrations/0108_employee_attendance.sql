CREATE TABLE employee_attendance (
  course_id TEXT NOT NULL,
  attendance_date TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  checked_in_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, attendance_date, employee_id)
);
