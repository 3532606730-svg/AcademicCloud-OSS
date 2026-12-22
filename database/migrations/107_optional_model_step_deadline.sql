-- Historical deadlines and step receipts stay immutable. New steps inherit their run's optional deadline.
ALTER TABLE research_agent_model_steps ALTER COLUMN deadline_at DROP NOT NULL;
