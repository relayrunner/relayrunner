-- RelayRunner used to add `/v1` to a provider's base URL. It now calls the base URL as saved, so
-- add `/v1` to saved URLs that lacked it, and every provider keeps the paths it's called at today.
UPDATE `provider_api` SET `base_url` = `base_url` || '/v1' WHERE `base_url` NOT LIKE '%/v1';
