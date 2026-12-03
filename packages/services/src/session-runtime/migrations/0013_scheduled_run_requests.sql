CREATE TABLE `scheduled_run_request` (
	`request_id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`run_id` text NOT NULL
);
