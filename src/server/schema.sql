-- Forge Orgsmith schema, version 1. Applied inside the schema named by database.schema (search_path is set).
-- NOTE FOR CODING AGENTS: never edit an applied migration. Add a new entry to MIGRATIONS in db.ts.

CREATE TABLE IF NOT EXISTS app_user (
  id              serial PRIMARY KEY,
  username        text NOT NULL UNIQUE CHECK (username ~ '^[A-Za-z0-9._-]{2,40}$'),
  display_name    text NOT NULL,
  password_hash   text NOT NULL,
  is_admin        boolean NOT NULL DEFAULT false,
  disabled        boolean NOT NULL DEFAULT false,
  must_change_password boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_login_at   timestamptz
);

CREATE TABLE IF NOT EXISTS user_session (
  id_hash     char(64) PRIMARY KEY,
  user_id     int NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  csrf        text NOT NULL,
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS customer (
  id    serial PRIMARY KEY,
  name  text NOT NULL UNIQUE
);

-- Orgsmith's own view of every org. Production rows are synced from the registry table; sandbox rows
-- mirror the sandbox table. Secrets are never copied here.
CREATE TABLE IF NOT EXISTS org (
  id                 serial PRIMARY KEY,
  org_id             char(18) NOT NULL UNIQUE,
  kind               text NOT NULL CHECK (kind IN ('production', 'sandbox')),
  customer_id        int REFERENCES customer(id),
  name               text NOT NULL,
  production_org_id  char(18),
  sandbox_name       text,
  login_url          text NOT NULL,
  instance_url       text,
  status             text NOT NULL DEFAULT 'active',
  verification       jsonb,
  write_enabled      boolean NOT NULL DEFAULT false,
  connection_mode    text,
  last_refresh_at    timestamptz,
  last_snapshot_id   bigint,
  created_at         timestamptz NOT NULL DEFAULT now(),
  -- INV-2: production can never be marked writable, whatever the code does.
  CONSTRAINT production_never_writable CHECK (kind = 'sandbox' OR write_enabled = false),
  CONSTRAINT sandbox_has_production CHECK (kind = 'production' OR production_org_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS org_production ON org(production_org_id);

-- Which production orgs (and their sandboxes) a user may see, and what they may do there.
CREATE TABLE IF NOT EXISTS org_grant (
  user_id            int NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  production_org_id  char(18) NOT NULL,
  level              text NOT NULL CHECK (level IN ('view', 'change', 'approve')),
  granted_by         text NOT NULL,
  granted_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, production_org_id)
);

CREATE TABLE IF NOT EXISTS job (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL,
  org_id       char(18),
  payload      jsonb NOT NULL DEFAULT '{}',
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  progress     int NOT NULL DEFAULT 0,
  message      text,
  result       jsonb,
  error        text,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  run_after    timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  heartbeat_at timestamptz,
  attempts     int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS job_queue ON job(status, run_after) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS job_org ON job(org_id, created_at DESC);

-- Content-addressed store: every metadata file version once, gzip-compressed.
CREATE TABLE IF NOT EXISTS blob (
  hash  char(64) PRIMARY KEY,
  size  int NOT NULL,
  gz    bytea NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshot (
  id           bigserial PRIMARY KEY,
  org_id       char(18) NOT NULL,
  job_id       bigint,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running',
  full_refresh boolean NOT NULL DEFAULT false,
  stats        jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS snapshot_org ON snapshot(org_id, id DESC);

CREATE TABLE IF NOT EXISTS component (
  id                  bigserial PRIMARY KEY,
  org_id              char(18) NOT NULL,
  type                text NOT NULL,
  full_name           text NOT NULL,
  parent              text,
  label               text,
  sf_id               text,
  content_hash        char(64),
  meta_hash           char(64),
  file_path           text,
  revision_count      int NOT NULL DEFAULT 0,
  created_by          text,
  created_at_sf       timestamptz,
  last_modified_by    text,
  last_modified_at    timestamptz,
  list_date           timestamptz,
  first_seen_snapshot bigint,
  last_seen_snapshot  bigint,
  deleted_at          timestamptz,
  search              tsvector,
  UNIQUE (org_id, type, full_name)
);
CREATE INDEX IF NOT EXISTS component_org_type ON component(org_id, type);
CREATE INDEX IF NOT EXISTS component_parent ON component(org_id, parent);
CREATE INDEX IF NOT EXISTS component_search ON component USING gin(search);

CREATE TABLE IF NOT EXISTS component_revision (
  id               bigserial PRIMARY KEY,
  component_id     bigint NOT NULL REFERENCES component(id) ON DELETE CASCADE,
  snapshot_id      bigint,
  content_hash     char(64) NOT NULL,
  source           text NOT NULL CHECK (source IN ('baseline', 'snapshot', 'orgsmith-deploy', 'deleted')),
  modified_by      text,
  modified_at      timestamptz,
  change_set_id    int,
  ticket_key       text,
  recorded_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS revision_component ON component_revision(component_id, id DESC);

CREATE TABLE IF NOT EXISTS setup_audit (
  org_id       char(18) NOT NULL,
  sf_id        text NOT NULL,
  created_at   timestamptz NOT NULL,
  created_by   text,
  action       text,
  section      text,
  display      text,
  PRIMARY KEY (org_id, sf_id)
);
CREATE INDEX IF NOT EXISTS setup_audit_date ON setup_audit(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS dependency (
  org_id    char(18) NOT NULL,
  from_id   bigint NOT NULL REFERENCES component(id) ON DELETE CASCADE,
  to_id     bigint NOT NULL REFERENCES component(id) ON DELETE CASCADE,
  kind      text NOT NULL,
  source    text NOT NULL,
  PRIMARY KEY (from_id, to_id, kind)
);
CREATE INDEX IF NOT EXISTS dependency_to ON dependency(to_id);
CREATE INDEX IF NOT EXISTS dependency_org ON dependency(org_id);

CREATE TABLE IF NOT EXISTS finding (
  id            bigserial PRIMARY KEY,
  org_id        char(18) NOT NULL,
  component_id  bigint NOT NULL REFERENCES component(id) ON DELETE CASCADE,
  rule_id       text NOT NULL,
  source        text NOT NULL CHECK (source IN ('rule', 'model')),
  severity      text NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
  category      text NOT NULL,
  title         text NOT NULL,
  message       text NOT NULL,
  line_start    int,
  line_end      int,
  fingerprint   char(64) NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'dismissed', 'fixed')),
  status_by     text,
  status_note   text,
  content_hash  char(64),
  first_seen    timestamptz NOT NULL DEFAULT now(),
  last_seen     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS finding_component ON finding(component_id);

CREATE TABLE IF NOT EXISTS model_review (
  id            bigserial PRIMARY KEY,
  org_id        char(18) NOT NULL,
  component_id  bigint NOT NULL REFERENCES component(id) ON DELETE CASCADE,
  content_hash  char(64) NOT NULL,
  result        jsonb NOT NULL,
  model         text NOT NULL,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_review_component ON model_review(component_id, id DESC);

CREATE TABLE IF NOT EXISTS model_cache (
  key         char(64) PRIMARY KEY,
  result      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS model_usage (
  id             bigserial PRIMARY KEY,
  customer_id    int,
  org_id         char(18),
  purpose        text NOT NULL,
  model          text NOT NULL,
  input_tokens   int NOT NULL DEFAULT 0,
  cached_tokens  int NOT NULL DEFAULT 0,
  output_tokens  int NOT NULL DEFAULT 0,
  username       text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_usage_customer ON model_usage(customer_id, created_at);

CREATE TABLE IF NOT EXISTS budget (
  customer_id     int PRIMARY KEY REFERENCES customer(id) ON DELETE CASCADE,
  monthly_tokens  int NOT NULL
);

CREATE TABLE IF NOT EXISTS api_usage (
  org_id  char(18) NOT NULL,
  day     date NOT NULL,
  calls   int NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, day)
);

-- Local ticket store (used until Jira is plugged in; see docs/agents/JIRA.md).
CREATE TABLE IF NOT EXISTS ticket (
  id                 serial PRIMARY KEY,
  key                text NOT NULL UNIQUE,
  title              text NOT NULL,
  description        text NOT NULL DEFAULT '',
  type               text NOT NULL DEFAULT 'Change',
  status             text NOT NULL DEFAULT 'Open',
  priority           text NOT NULL DEFAULT 'Medium',
  reporter           text NOT NULL,
  assignee           text,
  production_org_id  char(18) NOT NULL,
  sandbox_org_id     char(18),
  external_key       text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ticket_org ON ticket(production_org_id, id DESC);

CREATE TABLE IF NOT EXISTS ticket_comment (
  id          serial PRIMARY KEY,
  ticket_id   int NOT NULL REFERENCES ticket(id) ON DELETE CASCADE,
  author      text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ticket_component (
  ticket_key    text NOT NULL,
  org_id        char(18) NOT NULL,
  type          text NOT NULL,
  full_name     text NOT NULL,
  relation      text NOT NULL DEFAULT 'changes',
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_key, org_id, type, full_name)
);
CREATE INDEX IF NOT EXISTS ticket_component_name ON ticket_component(org_id, type, full_name);

CREATE TABLE IF NOT EXISTS cr_analysis (
  id          serial PRIMARY KEY,
  ticket_id   int NOT NULL REFERENCES ticket(id) ON DELETE CASCADE,
  version     int NOT NULL,
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ready', 'failed', 'accepted', 'superseded')),
  body        jsonb,
  markdown    text,
  trace       jsonb NOT NULL DEFAULT '[]',
  model       text,
  job_id      bigint,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ticket_id, version)
);

CREATE TABLE IF NOT EXISTS change_set (
  id             serial PRIMARY KEY,
  ticket_id      int REFERENCES ticket(id) ON DELETE SET NULL,
  analysis_id    int,
  org_id         char(18) NOT NULL,
  title          text NOT NULL,
  status         text NOT NULL DEFAULT 'draft',
  ops            jsonb NOT NULL DEFAULT '[]',
  files          jsonb NOT NULL DEFAULT '[]',
  package_hash   char(64),
  validation     jsonb,
  deployment     jsonb,
  published      jsonb,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS approval (
  id             serial PRIMARY KEY,
  change_set_id  int NOT NULL REFERENCES change_set(id) ON DELETE CASCADE,
  package_hash   char(64) NOT NULL,
  decision       text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decided_by     text NOT NULL,
  comment        text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Append-only, hash-chained. Each row's hash covers the previous row's hash.
CREATE TABLE IF NOT EXISTS audit (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  actor      text NOT NULL,
  action     text NOT NULL,
  target     text,
  detail     jsonb NOT NULL DEFAULT '{}',
  prev_hash  char(64) NOT NULL,
  hash       char(64) NOT NULL
);

CREATE TABLE IF NOT EXISTS setting (
  key    text PRIMARY KEY,
  value  jsonb NOT NULL
);
