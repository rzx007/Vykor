CREATE TABLE `scheduled_task_create_request` (
	`request_id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`fingerprint` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `scheduled_task_create_request_task_idx` ON `scheduled_task_create_request` (`task_id`);