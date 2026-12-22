-- Each witness keeps its own source anchor and revision as a project evidence card.
ALTER TABLE research_project_evidence ADD COLUMN comparison_id TEXT;
ALTER TABLE research_project_evidence ADD COLUMN comparison_text_basis TEXT
  CHECK (comparison_text_basis IN ('native_text', 'ocr'));
