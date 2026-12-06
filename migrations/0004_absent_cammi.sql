ALTER TABLE `messages` ADD `category` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `read_at` integer;--> statement-breakpoint
CREATE INDEX `messages_inbox_idx` ON `messages` (`direction`,`kind`,`at`);