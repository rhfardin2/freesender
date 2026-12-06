ALTER TABLE `leads` ADD `verify_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `leads` ADD `verified_at` integer;