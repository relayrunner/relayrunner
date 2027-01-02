# Correct older macOS rollups

New builds separate standard, large and xlarge runners. Old rows still have one sample label. A row with a standard sample can include larger jobs, and the reverse is also true. Rebuild from job timings even if the sample looks correct.

After all writers run the new code, process one UTC day per installation at a time, oldest first. Use the active app database only. The normal copier takes care of the standby. Find candidate days with this query, binding the installation and the start of the oldest complete UTC day that still has timings. With 62 days of retention, start at UTC midnight 61 days ago.

```sql
select distinct hour - hour % 86400000 as day
from job_rollup_hour
where installation_id = ? and hour >= ? and runner = 'github:macos'
order by day
```

Keep the initial list. Standard jobs retain this key after a rebuild. Include today for hours already built. Hours can look correct while the daily job detail combines sizes.

For each candidate, use the app database layer to run the following statement with the day as a one-element JSON array of epoch milliseconds, the installation ID and the day as epoch milliseconds. Check retention again before each write. Skip days that have expired.

```sql
update job_rollup_state
set dirty_days = ?, updated_at = updated_at + 1
where installation_id = ? and built_through > ? and dirty_days = '[]'
```

If other days are pending, wait for the queue to drain and retry. The hourly worker rebuilds the hours, completed detail and saved reports from source jobs. Wait for the mark to clear before continuing. This keeps Overview on its saved reads. A repeat rebuild replaces the rows and leaves recorded costs intact.

The worker refuses to rebuild expired days. Coarser daily rows, flushed installations and any other history without complete source jobs keep the original estimates. The remaining counters cannot establish how many minutes belonged to each size.
