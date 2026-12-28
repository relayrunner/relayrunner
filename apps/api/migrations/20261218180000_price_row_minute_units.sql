-- Price files price a machine a minute or a second; the hour unit is gone. The only rows priced an
-- hour are the mock's ($0.216 and $0.396 an hour), so they become the same prices a minute, exact.
-- `entry` keeps the row as the file wrote it then.
UPDATE `price_row` SET `unit` = 'machine_minute', `price_usd` = CASE `price_usd` WHEN '0.216' THEN '0.0036' ELSE '0.0066' END
  WHERE `unit` = 'machine_hour' AND `price_usd` IN ('0.216', '0.396');
