UPDATE users
SET avatar_url = 'https://mboamessenger.com/mboa-logo.png',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE username = 'mboa.messenger'
  AND role = 'admin'
  AND deleted_at IS NULL;
