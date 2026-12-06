CREATE TABLE `lead_list_members` (
	`list_id` text NOT NULL,
	`lead_id` text NOT NULL,
	`added_at` integer NOT NULL,
	FOREIGN KEY (`list_id`) REFERENCES `lead_lists`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lead_list_members_pk` ON `lead_list_members` (`list_id`,`lead_id`);--> statement-breakpoint
CREATE INDEX `lead_list_members_lead_idx` ON `lead_list_members` (`lead_id`);--> statement-breakpoint
INSERT OR IGNORE INTO `lead_list_members` (`list_id`, `lead_id`, `added_at`) SELECT `list_id`, `id`, `created_at` FROM `leads` WHERE `list_id` IS NOT NULL;
