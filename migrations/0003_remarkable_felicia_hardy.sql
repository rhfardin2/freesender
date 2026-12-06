CREATE TABLE `campaign_leads` (
	`id` text PRIMARY KEY NOT NULL,
	`campaign_id` text NOT NULL,
	`lead_id` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`stop_reason` text,
	`steps_sent` integer DEFAULT 0 NOT NULL,
	`mailbox_id` text,
	`next_due_at` integer NOT NULL,
	`thread_subject` text,
	`last_message_id` text,
	`references` text,
	`provider_thread_id` text,
	`added_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`campaign_id`) REFERENCES `campaigns`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `campaign_leads_unique_idx` ON `campaign_leads` (`campaign_id`,`lead_id`);--> statement-breakpoint
CREATE INDEX `campaign_leads_due_idx` ON `campaign_leads` (`campaign_id`,`state`,`next_due_at`);--> statement-breakpoint
CREATE INDEX `campaign_leads_lead_idx` ON `campaign_leads` (`lead_id`);--> statement-breakpoint
CREATE TABLE `campaign_mailboxes` (
	`campaign_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	FOREIGN KEY (`campaign_id`) REFERENCES `campaigns`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `campaign_mailboxes_idx` ON `campaign_mailboxes` (`campaign_id`,`mailbox_id`);--> statement-breakpoint
CREATE TABLE `campaign_steps` (
	`id` text PRIMARY KEY NOT NULL,
	`campaign_id` text NOT NULL,
	`position` integer NOT NULL,
	`delay_days` integer DEFAULT 3 NOT NULL,
	`thread_mode` text DEFAULT 'reply' NOT NULL,
	`no_link` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`campaign_id`) REFERENCES `campaigns`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `campaign_steps_position_idx` ON `campaign_steps` (`campaign_id`,`position`);--> statement-breakpoint
CREATE TABLE `campaigns` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`status_reason` text,
	`approval_mode` text DEFAULT 'every_wave' NOT NULL,
	`schedule` text NOT NULL,
	`start_at` integer,
	`daily_new_leads` integer DEFAULT 50 NOT NULL,
	`stop_on_reply` text DEFAULT 'domain' NOT NULL,
	`track_opens` integer DEFAULT false NOT NULL,
	`track_clicks` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `send_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`campaign_id` text NOT NULL,
	`campaign_lead_id` text NOT NULL,
	`lead_id` text NOT NULL,
	`step_id` text NOT NULL,
	`step_index` integer NOT NULL,
	`variant_id` text,
	`mailbox_id` text NOT NULL,
	`state` text NOT NULL,
	`scheduled_at` integer NOT NULL,
	`wave_date` text NOT NULL,
	`message_id_header` text NOT NULL,
	`to_address` text NOT NULL,
	`subject` text NOT NULL,
	`body_text` text NOT NULL,
	`in_reply_to` text,
	`references` text,
	`guard` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`message_row_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`campaign_lead_id`) REFERENCES `campaign_leads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `send_jobs_unique_idx` ON `send_jobs` (`campaign_lead_id`,`step_id`);--> statement-breakpoint
CREATE INDEX `send_jobs_mailbox_idx` ON `send_jobs` (`mailbox_id`,`state`,`scheduled_at`);--> statement-breakpoint
CREATE INDEX `send_jobs_campaign_idx` ON `send_jobs` (`campaign_id`,`state`);--> statement-breakpoint
CREATE TABLE `step_variants` (
	`id` text PRIMARY KEY NOT NULL,
	`step_id` text NOT NULL,
	`campaign_id` text NOT NULL,
	`label` text DEFAULT 'A' NOT NULL,
	`subject` text DEFAULT '' NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`weight` integer DEFAULT 1 NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`step_id`) REFERENCES `campaign_steps`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `step_variants_step_idx` ON `step_variants` (`step_id`);--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `ramp_started_at` integer;--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `inbound_cursor` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `campaign_id` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `campaign_lead_id` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `lead_id` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `step_id` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `variant_id` text;--> statement-breakpoint
CREATE INDEX `messages_campaign_idx` ON `messages` (`campaign_id`,`direction`);