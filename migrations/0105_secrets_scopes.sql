-- Add the core.credentials:secrets and core.proxies:secrets scopes to every
-- grant that could read those values before the scopes existed, so existing
-- users, API keys, OAuth tokens and script authors keep the access they had.
--
--   core.credentials:read  -> also core.credentials:secrets
--   core.proxies:manage    -> also core.proxies:secrets
--
-- Every proxy route needs core.proxies:manage, so that is the grant that could
-- read proxy passwords. Wildcard grants (core.admin:*, core.credentials:*,
-- core.proxies:*) already cover the new scopes and are left alone. Grants made
-- after this migration must ask for the :secrets scopes explicitly.
--
-- Only well-formed JSON arrays are touched, and a row that already holds the
-- new scope is skipped, so running it twice changes nothing.
UPDATE users
SET scopes = json_insert(scopes, '$[#]', 'core.credentials:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(users.scopes) WHERE value = 'core.credentials:read')
  AND NOT EXISTS (SELECT 1 FROM json_each(users.scopes) WHERE value = 'core.credentials:secrets');
--> statement-breakpoint
UPDATE api_keys
SET scopes = json_insert(scopes, '$[#]', 'core.credentials:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'core.credentials:read')
  AND NOT EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'core.credentials:secrets');
--> statement-breakpoint
UPDATE oauth_access_tokens
SET scopes = json_insert(scopes, '$[#]', 'core.credentials:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(oauth_access_tokens.scopes) WHERE value = 'core.credentials:read')
  AND NOT EXISTS (SELECT 1 FROM json_each(oauth_access_tokens.scopes) WHERE value = 'core.credentials:secrets');
--> statement-breakpoint
UPDATE oauth_refresh_tokens
SET scopes = json_insert(scopes, '$[#]', 'core.credentials:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(oauth_refresh_tokens.scopes) WHERE value = 'core.credentials:read')
  AND NOT EXISTS (SELECT 1 FROM json_each(oauth_refresh_tokens.scopes) WHERE value = 'core.credentials:secrets');
--> statement-breakpoint
UPDATE oauth_authorization_codes
SET scopes = json_insert(scopes, '$[#]', 'core.credentials:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(oauth_authorization_codes.scopes) WHERE value = 'core.credentials:read')
  AND NOT EXISTS (SELECT 1 FROM json_each(oauth_authorization_codes.scopes) WHERE value = 'core.credentials:secrets');
--> statement-breakpoint
UPDATE automation_authors
SET scopes = json_insert(scopes, '$[#]', 'core.credentials:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(automation_authors.scopes) WHERE value = 'core.credentials:read')
  AND NOT EXISTS (SELECT 1 FROM json_each(automation_authors.scopes) WHERE value = 'core.credentials:secrets');
--> statement-breakpoint
UPDATE users
SET scopes = json_insert(scopes, '$[#]', 'core.proxies:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(users.scopes) WHERE value = 'core.proxies:manage')
  AND NOT EXISTS (SELECT 1 FROM json_each(users.scopes) WHERE value = 'core.proxies:secrets');
--> statement-breakpoint
UPDATE api_keys
SET scopes = json_insert(scopes, '$[#]', 'core.proxies:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'core.proxies:manage')
  AND NOT EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'core.proxies:secrets');
--> statement-breakpoint
UPDATE oauth_access_tokens
SET scopes = json_insert(scopes, '$[#]', 'core.proxies:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(oauth_access_tokens.scopes) WHERE value = 'core.proxies:manage')
  AND NOT EXISTS (SELECT 1 FROM json_each(oauth_access_tokens.scopes) WHERE value = 'core.proxies:secrets');
--> statement-breakpoint
UPDATE oauth_refresh_tokens
SET scopes = json_insert(scopes, '$[#]', 'core.proxies:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(oauth_refresh_tokens.scopes) WHERE value = 'core.proxies:manage')
  AND NOT EXISTS (SELECT 1 FROM json_each(oauth_refresh_tokens.scopes) WHERE value = 'core.proxies:secrets');
--> statement-breakpoint
UPDATE oauth_authorization_codes
SET scopes = json_insert(scopes, '$[#]', 'core.proxies:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(oauth_authorization_codes.scopes) WHERE value = 'core.proxies:manage')
  AND NOT EXISTS (SELECT 1 FROM json_each(oauth_authorization_codes.scopes) WHERE value = 'core.proxies:secrets');
--> statement-breakpoint
UPDATE automation_authors
SET scopes = json_insert(scopes, '$[#]', 'core.proxies:secrets')
WHERE json_valid(scopes) AND json_type(scopes) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(automation_authors.scopes) WHERE value = 'core.proxies:manage')
  AND NOT EXISTS (SELECT 1 FROM json_each(automation_authors.scopes) WHERE value = 'core.proxies:secrets');
