CREATE INDEX `leads_verify_version_idx` ON `leads` (`verify_version`);--> statement-breakpoint
CREATE INDEX `send_jobs_due_idx` ON `send_jobs` (`state`,`scheduled_at`);