CREATE TABLE `play_players` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`play_id` integer NOT NULL,
	`user_id` integer,
	`name` text,
	`won` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`play_id`) REFERENCES `plays`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_play_players_play` ON `play_players` (`play_id`);--> statement-breakpoint
CREATE INDEX `idx_play_players_user` ON `play_players` (`user_id`);