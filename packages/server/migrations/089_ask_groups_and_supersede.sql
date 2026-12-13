-- A task can be closed in favour of another one that carries the work on. The link
-- is what the two task pages point at each other with; the closed task keeps its
-- thread. Deleting the replacement leaves the closed task closed, without a link.
ALTER TABLE tasks
    ADD COLUMN superseded_by_task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
    ADD CONSTRAINT tasks_not_superseded_by_itself CHECK (superseded_by_task_id <> id);

-- The replacement's page lists the tasks it took over from.
CREATE INDEX idx_tasks_superseded_by ON tasks (superseded_by_task_id)
    WHERE superseded_by_task_id IS NOT NULL;

-- A task row counts the asks its viewer has not seen, and the task page lists them.
-- Both read one task's unread rows at a time.
CREATE INDEX idx_admin_mentions_task_unread ON admin_mentions (task_id, user_id)
    WHERE read_at IS NULL AND archived_at IS NULL;
