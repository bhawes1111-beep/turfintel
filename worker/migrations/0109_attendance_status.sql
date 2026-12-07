ALTER TABLE employee_attendance ADD COLUMN status TEXT NOT NULL DEFAULT 'present'
  CHECK (status IN ('present', 'late', 'call_out'));
