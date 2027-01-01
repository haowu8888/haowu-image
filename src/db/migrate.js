// 只追加新版本，已上线的版本不要改
const MIGRATIONS = [
  `
  -- 本站账号：接了通行证时 pass_user_id 关联通行证用户，balance 是通行证余额的缓存；
  -- 本地开发（没接通行证）时 balance 就是真实余额
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    pass_user_id INTEGER UNIQUE,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    balance INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  -- 本地钱包流水（只在没接通行证时用），idem_key 保证同一任务只扣一次、只退一次
  CREATE TABLE local_ledger (
    idem_key TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    refunded_at TEXT,
    created_at TEXT NOT NULL
  );

  -- 后台可改的配置（价格、尺寸、限额、文本模型、安全提示词…），value 是 JSON
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 生图接口：OpenAI 兼容 /images/generations + /images/edits；models 逗号分隔，按 sort 顺序逐个尝试
  CREATE TABLE providers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL,
    models TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    supports_edit INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE styles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    cover_id TEXT,
    sort INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 用户上传的参考图（统一转成 PNG，长边不超过 2048）
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX uploads_user ON uploads(user_id, created_at);

  -- 一张图 = 一个任务；一次点「生成」出几张就是同一 batch_id 下几个任务，分别扣费、分别退费
  CREATE TABLE generations (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('text', 'edit')),
    prompt TEXT NOT NULL,
    final_prompt TEXT NOT NULL,
    style_id TEXT,
    ratio TEXT NOT NULL,
    size TEXT NOT NULL,
    ref_ids TEXT NOT NULL DEFAULT '[]',
    no_text INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
    cost INTEGER NOT NULL DEFAULT 0,
    charged INTEGER NOT NULL DEFAULT 0,
    refunded INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    width INTEGER,
    height INTEGER,
    ext TEXT,
    bytes INTEGER,
    duration_ms INTEGER,
    is_public INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    featured INTEGER NOT NULL DEFAULT 0,
    likes INTEGER NOT NULL DEFAULT 0,
    remixes INTEGER NOT NULL DEFAULT 0,
    remix_of TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    published_at TEXT,
    deleted_at TEXT
  );
  CREATE INDEX generations_user ON generations(user_id, created_at);
  CREATE INDEX generations_status ON generations(status, created_at);
  CREATE INDEX generations_public ON generations(is_public, hidden, published_at);

  -- 每次调用接口的记录：后台看各接口成功率、耗时
  CREATE TABLE attempts (
    id INTEGER PRIMARY KEY,
    generation_id TEXT NOT NULL,
    provider_id INTEGER,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    ok INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX attempts_time ON attempts(created_at);

  CREATE TABLE likes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    generation_id TEXT NOT NULL REFERENCES generations(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, generation_id)
  );

  CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY,
    user_id INTEGER,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  `,
  `
  CREATE INDEX generations_featured_style ON generations(style_id, published_at DESC, id)
    WHERE featured = 1 AND is_public = 1 AND hidden = 0 AND status = 'done' AND deleted_at IS NULL;
  `,
  `
  -- 接口协议：auto（默认优先 /images/*，遇到 404/405/不支持自动降级 /chat/completions）、images（仅 /images/*）、chat（CLIProxyAPI / Chat Completions 生图）
  ALTER TABLE providers ADD COLUMN protocol TEXT NOT NULL DEFAULT 'auto';

  -- 统一生图网关请求日志（/v1/images/generations 与 /v1/images/edits），通过 'gw:' || id 关联 attempts 明细
  CREATE TABLE gateway_logs (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('text', 'edit')),
    prompt TEXT NOT NULL,
    requested_model TEXT NOT NULL DEFAULT 'auto',
    size TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 1,
    ref_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    attempts_count INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX gateway_logs_time ON gateway_logs(created_at DESC);
  CREATE INDEX gateway_logs_status ON gateway_logs(status, created_at DESC);
  CREATE INDEX attempts_generation ON attempts(generation_id);
  `,
  `
  CREATE INDEX attempts_provider ON attempts(provider_id);
  `,
  `
  -- 多网关 API Key 管理：按项目分配独立密钥、启停、限流与调用计数
  CREATE TABLE gateway_keys (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_preview TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    rpm_limit INTEGER NOT NULL DEFAULT 0,
    total_calls INTEGER NOT NULL DEFAULT 0,
    ok_calls INTEGER NOT NULL DEFAULT 0,
    failed_calls INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    created_at TEXT NOT NULL
  );

  ALTER TABLE gateway_logs ADD COLUMN key_id INTEGER;
  ALTER TABLE gateway_logs ADD COLUMN key_name TEXT NOT NULL DEFAULT '';
  `,
  `
  ALTER TABLE providers ADD COLUMN weight INTEGER NOT NULL DEFAULT 1
    CHECK (typeof(weight) = 'integer' AND weight > 0);
  `,
  `
  CREATE INDEX attempts_provider_model_time ON attempts(provider_id, model, created_at DESC, id DESC);
  `,
  `
  ALTER TABLE generations ADD COLUMN charge_in_flight INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE generations ADD COLUMN refund_last_attempt_at TEXT;
  ALTER TABLE generations ADD COLUMN refund_last_error TEXT NOT NULL DEFAULT '';
  ALTER TABLE generations ADD COLUMN retry_of TEXT;
  -- 旧版按插入顺序逐张扣费，同一批只有第一张未标记扣费的任务可能已发出请求。
  UPDATE generations SET charge_in_flight = 1 WHERE rowid IN (
    SELECT MIN(rowid) FROM generations WHERE error = '扣费中' AND charged = 0 AND cost > 0 GROUP BY batch_id
  );
  CREATE UNIQUE INDEX generations_retry_of ON generations(retry_of) WHERE retry_of IS NOT NULL;
  CREATE INDEX generations_batch_user ON generations(batch_id, user_id);

  CREATE TABLE studio_presets (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    style_id TEXT,
    ratio TEXT NOT NULL,
    no_text INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX studio_presets_user ON studio_presets(user_id, created_at DESC);
  `
];

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get();
  let version = row ? row.version : 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  for (; version < MIGRATIONS.length; version += 1) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]);
      db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
