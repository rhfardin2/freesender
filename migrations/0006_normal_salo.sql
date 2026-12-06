CREATE TABLE `placement_results` (
	`id` text PRIMARY KEY NOT NULL,
	`test_id` text NOT NULL,
	`sender_mailbox_id` text NOT NULL,
	`seed_mailbox_id` text NOT NULL,
	`message_id` text NOT NULL,
	`state` text NOT NULL,
	`folder` text,
	`spf` text,
	`dkim` text,
	`dmarc` text,
	`error` text,
	`sent_at` integer,
	`arrived_at` integer,
	FOREIGN KEY (`test_id`) REFERENCES `placement_tests`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `placement_results_test_idx` ON `placement_results` (`test_id`);--> statement-breakpoint
CREATE INDEX `placement_results_message_idx` ON `placement_results` (`message_id`);--> statement-breakpoint
CREATE INDEX `placement_results_sender_idx` ON `placement_results` (`sender_mailbox_id`);--> statement-breakpoint
CREATE TABLE `placement_tests` (
	`id` text PRIMARY KEY NOT NULL,
	`subject` text NOT NULL,
	`body_text` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `warmup_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`from_mailbox_id` text NOT NULL,
	`to_mailbox_id` text NOT NULL,
	`message_id` text NOT NULL,
	`in_reply_to` text,
	`subject` text NOT NULL,
	`state` text NOT NULL,
	`folder` text,
	`reply_due_at` integer,
	`sent_at` integer NOT NULL,
	`arrived_at` integer
);
--> statement-breakpoint
CREATE INDEX `warmup_message_id_idx` ON `warmup_messages` (`message_id`);--> statement-breakpoint
CREATE INDEX `warmup_from_idx` ON `warmup_messages` (`from_mailbox_id`,`sent_at`);--> statement-breakpoint
CREATE INDEX `warmup_due_idx` ON `warmup_messages` (`state`,`reply_due_at`);--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `is_seed` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `warmup_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `warmup_daily_target` integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `warmup_started_at` integer;