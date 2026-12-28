-- App installs and uninstalls held briefly, so related ones reach operators as one ping.
CREATE TABLE `operator_install_ping` (
	`key` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`data` text NOT NULL
);
