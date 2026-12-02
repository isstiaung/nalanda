CREATE TABLE `kosync_attempts` (
	`address` text NOT NULL,
	`username` text DEFAULT '' NOT NULL,
	`attempted_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_kosync_attempts_at` ON `kosync_attempts` (`attempted_at`,`address`,`username`);--> statement-breakpoint
CREATE TABLE `kosync_devices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`session_key` text NOT NULL,
	`name` text NOT NULL,
	`username` text NOT NULL,
	`key_hash` text NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`last_seen_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `kosync_devices_username_unique` ON `kosync_devices` (`username`);--> statement-breakpoint
CREATE INDEX `idx_kosync_devices_user` ON `kosync_devices` (`user_id`);--> statement-breakpoint
CREATE TABLE `kosync_documents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`session_key` text NOT NULL,
	`document` text NOT NULL,
	`item_id` integer,
	`dismissed` integer DEFAULT false NOT NULL,
	`progress` text NOT NULL,
	`percentage` real NOT NULL,
	`device` text NOT NULL,
	`device_id` text DEFAULT '' NOT NULL,
	`synced_at` integer NOT NULL,
	`progress_id` integer,
	`first_seen_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_kosync_documents_user_document` ON `kosync_documents` (`user_id`,`document`);--> statement-breakpoint
CREATE INDEX `idx_kosync_documents_item` ON `kosync_documents` (`item_id`);