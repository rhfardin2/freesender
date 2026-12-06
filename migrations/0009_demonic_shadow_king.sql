ALTER TABLE `mailboxes` ADD `last_polled_at` integer;--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `send_lease_until` integer;