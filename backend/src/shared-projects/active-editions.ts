export const activeEditions = `FROM shared_manuscript_editions e
  JOIN accounts a ON a.id = e.owner_account_id AND a.state = 'active' AND a.archived_at IS NULL
  LEFT JOIN shared_project_briefs b ON b.id = e.shared_id AND b.owner_account_id = e.owner_account_id
  JOIN research_manuscripts m ON m.id = e.source_manuscript_id AND m.account_id = e.owner_account_id
    AND m.archived_at IS NULL
  JOIN research_projects p ON p.id = m.project_id AND p.account_id = m.account_id
    AND p.archived_at IS NULL AND p.status != 'archived'
  WHERE e.status = 'active' AND (e.shared_id IS NULL OR m.project_id = b.project_id)`;
