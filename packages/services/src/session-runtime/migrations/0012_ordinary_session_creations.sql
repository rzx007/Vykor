CREATE TABLE `ordinary_session_creations` (
	`id` text PRIMARY KEY NOT NULL,
	`fingerprint` text NOT NULL,
	`cwd` text NOT NULL,
	`project_path` text,
	`settings_json` text NOT NULL,
	`completed` integer DEFAULT false NOT NULL
);
