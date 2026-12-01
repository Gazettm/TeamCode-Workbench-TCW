package dev.tcw.server;

import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
class ActivityFeed {
    record ProjectActivity(String projectId, long latest, long unread) {}
    private final JdbcTemplate db;
    private final ProjectService projects;

    ActivityFeed(JdbcTemplate db, ProjectService projects) {
        this.db = db;
        this.projects = projects;
    }

    List<ProjectActivity> snapshot(String userId) {
        return db.query("""
            SELECT m.project_id,
                COALESCE((SELECT MAX(a.id) FROM activities a WHERE a.project_id=m.project_id),0),
                (SELECT COUNT(*) FROM activities a
                    WHERE a.project_id=m.project_id AND a.id > COALESCE(r.last_read_id,0)
                      AND a.actor_id <> m.user_id AND a.occurred_at >= m.joined_at)
            FROM project_members m
            LEFT JOIN project_activity_reads r ON r.project_id=m.project_id AND r.user_id=m.user_id
            WHERE m.user_id=?
            ORDER BY m.project_id
            """, (rs, row) -> new ProjectActivity(rs.getString(1), rs.getLong(2), rs.getLong(3)), userId);
    }

    @Transactional
    void markRead(String projectId, String userId, long through) {
        db.queryForList("SELECT id FROM projects WHERE id=? FOR UPDATE", projectId);
        projects.requireMember(projectId, userId);
        if (through == 0) return;
        if (db.queryForObject("SELECT COUNT(*) FROM activities WHERE project_id=? AND id=?", Integer.class, projectId, through) != 1) {
            throw ApiFailure.input("动态编号不属于此项目。请刷新后重试。");
        }
        db.update("""
            INSERT INTO project_activity_reads(project_id,user_id,last_read_id) VALUES (?,?,?)
            ON DUPLICATE KEY UPDATE last_read_id=GREATEST(last_read_id,?)
            """, projectId, userId, through, through);
    }
}
