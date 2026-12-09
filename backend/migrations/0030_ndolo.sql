CREATE TABLE ndolo_preferences (
  user_id TEXT PRIMARY KEY NOT NULL,
  sexe TEXT NOT NULL CHECK (sexe IN ('homme', 'femme')),
  rules_version INTEGER NOT NULL DEFAULT 1 CHECK (rules_version >= 1),
  rules_accepted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE ndolo_posts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  sexe TEXT NOT NULL CHECK (sexe IN ('homme', 'femme')),
  age INTEGER NOT NULL CHECK (age BETWEEN 18 AND 100),
  ville TEXT NOT NULL CHECK (length(trim(ville)) BETWEEN 1 AND 80),
  profession TEXT NOT NULL CHECK (length(trim(profession)) BETWEEN 1 AND 80),
  texte TEXT CHECK (texte IS NULL OR length(texte) <= 300),
  image_url TEXT NOT NULL,
  face_masked INTEGER NOT NULL CHECK (face_masked IN (0, 1)),
  mask_confirmed INTEGER NOT NULL CHECK (mask_confirmed IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'pending_review', 'replaced', 'deleted')),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_ndolo_posts_one_active_per_user
  ON ndolo_posts (user_id)
  WHERE status = 'active';

CREATE INDEX idx_ndolo_posts_feed
  ON ndolo_posts (sexe, status, created_at DESC, id DESC);

CREATE INDEX idx_ndolo_posts_user_status
  ON ndolo_posts (user_id, status, created_at DESC);

CREATE TABLE ndolo_reports (
  id TEXT PRIMARY KEY NOT NULL,
  post_id TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  motif TEXT NOT NULL CHECK (motif IN ('visage_visible', 'contenu_inapproprie', 'faux_profil', 'harcelement')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (post_id) REFERENCES ndolo_posts (id) ON DELETE CASCADE,
  FOREIGN KEY (reporter_id) REFERENCES users (id) ON DELETE CASCADE,
  UNIQUE (post_id, reporter_id)
);

CREATE INDEX idx_ndolo_reports_post
  ON ndolo_reports (post_id, created_at);

CREATE TABLE ndolo_rate_limits (
  user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('publish', 'report')),
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count >= 0),
  PRIMARY KEY (user_id, action),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
