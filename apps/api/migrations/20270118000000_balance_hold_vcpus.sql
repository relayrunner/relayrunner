-- The vCPUs of the machine a hold pays for, to limit how many a provider runs at once (src/holds.ts).
ALTER TABLE `balance_hold` ADD `vcpus` integer;
