CREATE TABLE `ordinary_prompt_receipts` (
	`input_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`run_id` text
);
