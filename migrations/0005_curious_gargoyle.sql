CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`job_id` text,
	`campaign_id` text,
	`lead_id` text,
	`at` integer NOT NULL,
	`url` text,
	`automated` integer DEFAULT false NOT NULL,
	`user_agent` text
);
--> statement-breakpoint
CREATE INDEX `events_campaign_idx` ON `events` (`campaign_id`,`type`);--> statement-breakpoint
CREATE INDEX `events_lead_idx` ON `events` (`lead_id`,`type`);--> statement-breakpoint
CREATE INDEX `events_job_idx` ON `events` (`job_id`,`type`);--> statement-breakpoint
ALTER TABLE `domains` ADD `tracking_host` text;--> statement-breakpoint
ALTER TABLE `send_jobs` ADD `track_code` text;--> statement-breakpoint
CREATE INDEX `send_jobs_track_code_idx` ON `send_jobs` (`track_code`);