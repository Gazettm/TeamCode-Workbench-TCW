CREATE TABLE project_activity_reads (
    project_id CHAR(36) NOT NULL,
    user_id CHAR(36) NOT NULL,
    last_read_id BIGINT NOT NULL,
    PRIMARY KEY (project_id, user_id),
    FOREIGN KEY (project_id, user_id) REFERENCES project_members(project_id, user_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE task_rounds ADD COLUMN commit_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;
