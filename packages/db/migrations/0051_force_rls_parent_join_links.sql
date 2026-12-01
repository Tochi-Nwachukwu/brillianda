-- Parent join links: forced row-level security like every school table.
ALTER TABLE parent_join_links FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE TRUNCATE ON parent_join_links FROM brillianda_app;
