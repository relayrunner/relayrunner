# Correct mixed per-second usage

A new rollup keeps recorded and unpriced per-second jobs in separate rows. Each row retains its own runtime and rounded minutes. Existing readers can price these rows without a schema change. Recorded costs, including zero, stay intact.

An older row with some recorded and some unpriced minutes retains the previous estimate until rebuilt. After all writers have deployed, find candidate days per installation in both tables. Bind the installation and the first complete UTC day in retention in each half. With 62 days of retention, that is midnight UTC 61 days ago.

```sql
select hour - hour % 86400000 as day from job_rollup_hour
where installation_id = ? and hour >= ?
  and unpriced_minutes > 0 and unpriced_minutes < rounded_minutes
union
select day from job_detail_day
where installation_id = ? and day >= ?
  and unpriced_minutes > 0 and unpriced_minutes < rounded_minutes
order by day
```

The list can include whole-minute runners. Those rows already price correctly. For each affected day, oldest first, mark the day through the active app database layer. Bind a one-element JSON array containing the UTC midnight in epoch milliseconds, the installation ID and that same timestamp. Skip days that have since left retention.

```sql
update job_rollup_state
set dirty_days = ?, updated_at = updated_at + 1
where installation_id = ? and built_through > ? and dirty_days = '[]'
```

Wait for any other marks to drain before retrying. Wait for the hourly worker to clear each mark before proceeding so reports keep reading saved days. Rebuilding replaces the hourly rows, daily detail and saved reports. Let the copier update the standby. Once source jobs expire, rounded minutes alone cannot recover the split of actual runtime.
