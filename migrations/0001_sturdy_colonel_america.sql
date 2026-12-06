CREATE TABLE `domains` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`dkim_selector` text,
	`dns_report` text,
	`dns_checked_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domains_name_unique` ON `domains` (`name`);--> statement-breakpoint
CREATE TABLE `mailboxes` (
	`id` text PRIMARY KEY NOT NULL,
	`address` text NOT NULL,
	`from_name` text DEFAULT '' NOT NULL,
	`domain_id` text NOT NULL,
	`connector` text NOT NULL,
	`credentials` text,
	`status` text DEFAULT 'paused' NOT NULL,
	`status_reason` text,
	`reply_to` text,
	`forward_to` text,
	`daily_cap` integer NOT NULL,
	`min_gap_seconds` integer NOT NULL,
	`max_gap_seconds` integer NOT NULL,
	`signature` text DEFAULT '' NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mailboxes_address_unique` ON `mailboxes` (`address`);--> statement-breakpoint
CREATE INDEX `mailboxes_domain_idx` ON `mailboxes` (`domain_id`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`direction` text NOT NULL,
	`mailbox_id` text,
	`from_address` text NOT NULL,
	`to_address` text NOT NULL,
	`subject` text DEFAULT '' NOT NULL,
	`message_id` text,
	`in_reply_to` text,
	`provider_id` text,
	`provider_thread_id` text,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`delivery_status` text,
	`delivery_detail` text,
	`at` integer NOT NULL,
	`body_text` text,
	`raw_key` text,
	`matched_message_id` text,
	`legacy_lead_id` text,
	`source` text,
	`error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `messages_message_id_idx` ON `messages` (`message_id`);--> statement-breakpoint
CREATE INDEX `messages_provider_id_idx` ON `messages` (`provider_id`);--> statement-breakpoint
CREATE INDEX `messages_to_idx` ON `messages` (`to_address`);--> statement-breakpoint
CREATE INDEX `messages_from_idx` ON `messages` (`from_address`);--> statement-breakpoint
CREATE INDEX `messages_at_idx` ON `messages` (`at`);--> statement-breakpoint
CREATE INDEX `messages_mailbox_idx` ON `messages` (`mailbox_id`,`direction`,`at`);--> statement-breakpoint
CREATE TABLE `suppressions` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`value` text NOT NULL,
	`reason` text NOT NULL,
	`note` text,
	`source` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `suppressions_kind_value_idx` ON `suppressions` (`kind`,`value`);