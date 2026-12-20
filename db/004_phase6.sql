-- Apply with: psql -v ON_ERROR_STOP=1 -f db/004_phase6.sql
-- SecureDesk AI — Phase 6 schema: document versions, chunk index, indexing jobs, corpus epoch.
--
-- Runs after 003_phase3.sql, as a superuser during first-boot initialisation
-- (docker-entrypoint-initdb.d) or from the test bootstrap. Safe to re-run: every object is
-- created conditionally and the one seeded row is keyed.
--
-- The shape follows one rule: the database is the source of truth for which policy text is
-- in force, and the vector index is a cache of it. A version becomes retrievable only by
-- being activated here, in a transaction that first proves it is completely indexed. The
-- retrieval layer resolves every candidate chunk id against the active versions, so a point
-- left behind in Qdrant can never become a citation.

-- ---------------------------------------------------------------------------
-- Document registry. One row per policy document that has ever existed. Retiring a
-- document is recorded here and blocks activation; it is not a delete, because the audit
-- trail and old citations still have to resolve.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.policy_document_registry (
  document_id  text PRIMARY KEY,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   text,
  retired_at   timestamptz,
  retired_by   text
);

-- ---------------------------------------------------------------------------
-- Versions.
--
-- `content_hash` is the sha256 of the parsed document (format, title, every section heading,
-- page and normalised body). Two uploads of identical content are the same version: the
-- unique constraint is the duplicate detector, not a comparison done in application code.
-- `status` is the lifecycle:
--   pending -> indexing -> indexed -> active -> superseded
--                      \-> failed
-- Only `indexed` can be activated, and only a fully indexed version ever reaches `indexed`.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.policy_document_version (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    text NOT NULL REFERENCES helpdesk.policy_document_registry(document_id) ON DELETE CASCADE,
  title          text NOT NULL,
  category       text NOT NULL CHECK (category IN ('hr', 'it', 'payroll', 'finance', 'security')),
  department     text NOT NULL DEFAULT 'all',
  access_level   text NOT NULL DEFAULT 'internal' CHECK (access_level IN ('internal', 'hr_only', 'it_only')),
  version        text NOT NULL CHECK (version ~ '^[0-9]+\.[0-9]+$'),
  effective_date date NOT NULL,
  source_format  text NOT NULL CHECK (source_format IN ('markdown', 'pdf')),
  source_filename text NOT NULL,
  source_bytes   integer NOT NULL CHECK (source_bytes > 0),
  content_hash   text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  section_count  integer NOT NULL DEFAULT 0 CHECK (section_count >= 0),
  chunk_count    integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'indexing', 'indexed', 'active', 'superseded', 'failed')),
  failure_reason text,
  duplicate_of   uuid REFERENCES helpdesk.policy_document_version(id) ON DELETE SET NULL,
  created_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  indexed_at     timestamptz,
  activated_at   timestamptz,
  superseded_at  timestamptz,
  UNIQUE (document_id, version),
  -- Duplicate detection: identical content under the same document id is one version.
  UNIQUE (document_id, content_hash)
);
CREATE INDEX IF NOT EXISTS policy_version_document ON helpdesk.policy_document_version (document_id, created_at DESC);
CREATE INDEX IF NOT EXISTS policy_version_status ON helpdesk.policy_document_version (status);

-- ---------------------------------------------------------------------------
-- Sections as parsed, before chunking. Kept so a re-index (a repair, a retry, a new
-- chunker) never needs the original upload again, and so an activation can prove the
-- section count it claims.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.policy_version_section (
  version_id   uuid NOT NULL REFERENCES helpdesk.policy_document_version(id) ON DELETE CASCADE,
  ordinal      integer NOT NULL CHECK (ordinal > 0),
  slug         text NOT NULL,
  heading      text NOT NULL,
  body         text NOT NULL,
  page         integer NOT NULL DEFAULT 1 CHECK (page > 0),
  content_hash text NOT NULL,
  PRIMARY KEY (version_id, slug),
  UNIQUE (version_id, ordinal)
);

-- ---------------------------------------------------------------------------
-- Chunks: the retrievable units. `vector_id` is the Qdrant point id, derived deterministically
-- from (version, section, ordinal), so re-running an index job overwrites the same points
-- instead of accumulating duplicates.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.policy_chunk (
  chunk_id        text PRIMARY KEY,
  version_id      uuid NOT NULL REFERENCES helpdesk.policy_document_version(id) ON DELETE CASCADE,
  section_slug    text NOT NULL,
  ordinal         integer NOT NULL CHECK (ordinal > 0),
  text            text NOT NULL,
  text_hash       text NOT NULL,
  embedding_model text NOT NULL,
  vector_id       uuid NOT NULL,
  indexed_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, section_slug, ordinal)
);
CREATE INDEX IF NOT EXISTS policy_chunk_version ON helpdesk.policy_chunk (version_id);
CREATE INDEX IF NOT EXISTS policy_chunk_hash ON helpdesk.policy_chunk (text_hash);

-- Embedding cache. Keyed by the chunk text, not by the version: an unchanged paragraph in a
-- new edition is embedded once and reused, which is what makes re-indexing incremental.
CREATE TABLE IF NOT EXISTS helpdesk.embedding_cache (
  text_hash  text NOT NULL,
  model      text NOT NULL,
  dims       integer NOT NULL CHECK (dims > 0),
  vector     bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (text_hash, model)
);

-- ---------------------------------------------------------------------------
-- Activation. Exactly one active version per document, and a corpus epoch that changes
-- whenever the active set changes. Retrieval cache keys include the epoch, so activating a
-- new edition makes every earlier cached answer unreachable in one step.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.policy_active (
  document_id  text PRIMARY KEY REFERENCES helpdesk.policy_document_registry(document_id) ON DELETE CASCADE,
  version_id   uuid NOT NULL REFERENCES helpdesk.policy_document_version(id) ON DELETE CASCADE,
  activated_at timestamptz NOT NULL DEFAULT now(),
  activated_by text
);

CREATE TABLE IF NOT EXISTS helpdesk.policy_corpus_epoch (
  id         integer PRIMARY KEY CHECK (id = 1),
  epoch      bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO helpdesk.policy_corpus_epoch (id, epoch) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Indexing jobs. The job record lives here, not in Redis: status, attempts, the last error
-- and the dead-letter list have to be queryable after a Redis restart, and the unique
-- idempotency key is what makes a repeated enqueue a no-op. Redis carries the dispatch list.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.index_job (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  kind            text NOT NULL CHECK (kind IN ('index', 'delete', 'retire')),
  document_id     text NOT NULL,
  version_id      uuid REFERENCES helpdesk.policy_document_version(id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'running', 'retrying', 'succeeded', 'failed', 'skipped')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts    integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  last_error      text,
  result          jsonb,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz
);
CREATE INDEX IF NOT EXISTS index_job_open ON helpdesk.index_job (status, created_at)
  WHERE status IN ('queued', 'retrying', 'running');
CREATE INDEX IF NOT EXISTS index_job_document ON helpdesk.index_job (document_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Grants.
--
-- The indexing service runs on the write pool (it is the component that writes policy
-- state); the read role may see version metadata and job status - what the admin status
-- screen shows - but not chunk text, because retrieval resolves chunks server-side from the
-- active corpus and no employee-facing query needs them.
-- ---------------------------------------------------------------------------
GRANT SELECT ON helpdesk.policy_document_registry, helpdesk.policy_document_version,
                helpdesk.policy_version_section, helpdesk.policy_active,
                helpdesk.policy_corpus_epoch, helpdesk.index_job
  TO helpdesk_read;
GRANT SELECT, INSERT, UPDATE, DELETE ON helpdesk.policy_document_registry,
                helpdesk.policy_document_version, helpdesk.policy_version_section,
                helpdesk.policy_chunk, helpdesk.embedding_cache, helpdesk.policy_active,
                helpdesk.index_job
  TO helpdesk_write;
GRANT SELECT, UPDATE ON helpdesk.policy_corpus_epoch TO helpdesk_write;
