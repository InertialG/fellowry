import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** 第 n 项把数据库从版本 n 升到 n+1。已发布的项不再修改，新改动追加在末尾。 */
export const MIGRATIONS = [`
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  intro TEXT NOT NULL,
  instructions TEXT NOT NULL,
  model_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,         -- 任意编辑都递增，用于发现编辑冲突
  config_version INTEGER NOT NULL DEFAULT 1,  -- 仅工作说明或模型变化时递增，用于判定在途请求失效
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  background TEXT NOT NULL,
  turn_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE memberships (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, agent_id)
) STRICT;

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  seq INTEGER NOT NULL,
  agent_id TEXT REFERENCES agents(id),        -- 空表示用户
  run_id TEXT UNIQUE REFERENCES runs(id),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (thread_id, seq)
) STRICT;

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  operation_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  target_id TEXT NOT NULL REFERENCES agents(id),
  target_config_version INTEGER NOT NULL,
  question_id TEXT NOT NULL REFERENCES messages(id),
  retry_of TEXT REFERENCES turns(id),
  history_ids TEXT NOT NULL,                  -- JSON 数组，只存引用，不另存正文
  replies INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('active', 'done', 'failed', 'stopped', 'superseded', 'interrupted')),
  reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (thread_id, operation_id)
) STRICT;
CREATE UNIQUE INDEX one_active_turn ON turns(thread_id) WHERE status = 'active';

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  step INTEGER NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  config_version INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'stale')),
  error TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (turn_id, step)
) STRICT;
`, `
ALTER TABLE agents ADD COLUMN deleted_at INTEGER;     -- 删除后仅留名字，用于历史消息署名
ALTER TABLE threads ADD COLUMN archived_at INTEGER;
ALTER TABLE threads ADD COLUMN new_first INTEGER NOT NULL DEFAULT 1;  -- 邀请面板是否把新成员排在前面
ALTER TABLE turns ADD COLUMN experiences TEXT NOT NULL DEFAULT '[]';  -- JSON 数组，只存 id、版本和范围，不存正文

CREATE TABLE experiences (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  condition TEXT NOT NULL,
  owner_id TEXT REFERENCES agents(id),        -- 空表示所有成员
  source_thread_id TEXT REFERENCES threads(id),
  source_message_id TEXT REFERENCES messages(id),
  source_deleted INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,         -- 任意改动都递增
  created_at INTEGER NOT NULL
) STRICT;

-- 试用记录。只记 ID 和数量，不收正文，因此不随讨论或成员删除。
CREATE TABLE trial_events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('invited', 'sent', 'answered', 'experience_saved')),
  thread_id TEXT,
  agent_id TEXT,
  data TEXT NOT NULL
) STRICT;
`, `
-- 用户已确认可以把内容发给哪个供应商，以及确认时看到的说明版本。
CREATE TABLE provider_consents (
  provider TEXT NOT NULL,
  disclosure TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (provider, disclosure)
) STRICT;
`, `
-- 多人接话：一轮可以有多位成员发言，经验按每次发言各自记录。
-- turns.target_id 在自动模式下是当前这一步的成员。
ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'host', 'partial'));
ALTER TABLE turns ADD COLUMN mode TEXT NOT NULL DEFAULT 'answer' CHECK (mode IN ('answer', 'auto'));
ALTER TABLE turns ADD COLUMN decisions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE turns ADD COLUMN excluded TEXT NOT NULL DEFAULT '[]';     -- 用户本次取消带入的经验 ID
ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'reply' CHECK (kind IN ('reply', 'decide'));
ALTER TABLE runs ADD COLUMN note TEXT NOT NULL DEFAULT '';            -- 请这位成员接话的说明
ALTER TABLE runs ADD COLUMN experiences TEXT NOT NULL DEFAULT '[]';   -- JSON 数组，只存 id、版本和范围，不存正文
UPDATE runs SET experiences = (SELECT experiences FROM turns WHERE turns.id = runs.turn_id);
ALTER TABLE turns DROP COLUMN experiences;
ALTER TABLE turns DROP COLUMN history_ids;

-- 讨论告一段落后的总结。经验由此自动形成。
ALTER TABLE threads ADD COLUMN reflect_at INTEGER;                    -- 到这个时间仍没有新消息就总结，空表示不需要
CREATE TABLE reflections (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),                       -- 用谁的模型
  model TEXT NOT NULL,
  manual INTEGER NOT NULL,
  after_seq INTEGER NOT NULL,                                         -- 新内容的范围：after_seq 之后，到 upto_seq 为止
  upto_seq INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  error TEXT,
  learned INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX one_running_reflection ON reflections(thread_id) WHERE status = 'running';
ALTER TABLE experiences ADD COLUMN origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'auto'));
ALTER TABLE experiences ADD COLUMN reflection_id TEXT REFERENCES reflections(id) ON DELETE SET NULL;
ALTER TABLE experiences ADD COLUMN replaced_by TEXT REFERENCES experiences(id) ON DELETE SET NULL;  -- 被哪条新经验取代，撤回新的就恢复
`, `
-- 讨论的公共状态：查明的事实、定下来的事、还没定的事。固定背景仍在 threads.background，页面上叫公告。
CREATE TABLE notes (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'open')),
  text TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0,                               -- 用户写下或确认过，不会被自动取代
  source_message_id TEXT REFERENCES messages(id),
  replaced_by TEXT REFERENCES notes(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
) STRICT;
ALTER TABLE threads ADD COLUMN noted_seq INTEGER NOT NULL DEFAULT 0;  -- 到这条消息为止，要点都已记下，可以不再逐条带入
ALTER TABLE threads ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0;     -- 这个讨论里的事不带到别处
ALTER TABLE threads ADD COLUMN demo INTEGER NOT NULL DEFAULT 0;       -- 示例讨论

-- 没被请到的成员，带着自己在另一个讨论里的上下文，判断要不要主动开口。
CREATE TABLE checks (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  config_version INTEGER NOT NULL,
  source_thread_id TEXT REFERENCES threads(id),                       -- 依据哪个讨论。那个讨论删除后为空，point 一并清空
  warm INTEGER NOT NULL,                                              -- 是否接着不久前的请求往下写
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'raised', 'quiet', 'failed', 'stale')),
  point TEXT NOT NULL DEFAULT '',
  experiences TEXT NOT NULL DEFAULT '[]',                             -- 判断时用到的经验，只存 id、版本和范围
  weight REAL NOT NULL DEFAULT 0,
  error TEXT,
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (turn_id, agent_id)
) STRICT;
ALTER TABLE runs ADD COLUMN check_id TEXT REFERENCES checks(id);      -- 因举手而发言时，对应哪次判断
ALTER TABLE runs ADD COLUMN outcome TEXT;                             -- 会控的打分和结论，JSON
ALTER TABLE runs ADD COLUMN cached_tokens INTEGER;
ALTER TABLE reflections ADD COLUMN cached_tokens INTEGER;
`, `
-- 以分支为核心的新版本。成员沿用 agents，旧讨论的各表保留原样，不再读写。
ALTER TABLE agents ADD COLUMN demo INTEGER NOT NULL DEFAULT 0;

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notice TEXT NOT NULL DEFAULT '',
  state_version INTEGER NOT NULL DEFAULT 1,   -- 公告、公共记录或成员变化时递增，成员据此知道要不要重看
  recorded_seq INTEGER NOT NULL DEFAULT 0,    -- 到这条发言为止，已整理进公共记录
  parent_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,  -- 从哪个讨论分出来
  parent_seq INTEGER,
  demo INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  read_seq INTEGER NOT NULL DEFAULT 0,        -- 到这条为止已并入主干
  seen_state INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, agent_id)
) STRICT;

CREATE TABLE facts (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  fixed INTEGER NOT NULL DEFAULT 0,           -- 用户写的，不会被自动删改
  created_at INTEGER NOT NULL
) STRICT;

-- 用户说一句话（或让某位成员说说）引起的一轮。
CREATE TABLE rounds (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  after_seq INTEGER NOT NULL,                 -- 由哪条发言引起
  target_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  nudge TEXT NOT NULL DEFAULT '',             -- 用户让 TA 说说时，TA 之前想的是什么
  wide INTEGER NOT NULL DEFAULT 0,            -- 请这位成员分几支各想一种，由用户挑
  status TEXT NOT NULL CHECK (status IN ('active', 'done', 'failed', 'stopped')),
  reason TEXT NOT NULL DEFAULT '',
  scores TEXT NOT NULL DEFAULT '{}',          -- 会控第一次给每位成员的分数，JSON
  created_at INTEGER NOT NULL,
  UNIQUE (room_id, operation_id)
) STRICT;
CREATE UNIQUE INDEX one_active_round ON rounds(room_id) WHERE status = 'active';

-- 从某位成员的主干末端分出的一支。
CREATE TABLE forks (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  room_id TEXT REFERENCES rooms(id) ON DELETE CASCADE,        -- 整理记忆的分支没有讨论
  round_id TEXT REFERENCES rounds(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('judge', 'speak', 'fold')),
  base INTEGER NOT NULL,                      -- 从主干的哪个位置分出
  upto_seq INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('running', 'raised', 'quiet', 'offered', 'merged', 'dropped', 'failed')),
  thought TEXT NOT NULL DEFAULT '',
  fact TEXT NOT NULL DEFAULT '',
  hold TEXT NOT NULL DEFAULT '',              -- 没开口的原因
  angle TEXT NOT NULL DEFAULT '',             -- 多想几种时，这一支的方向
  draft TEXT NOT NULL DEFAULT '',             -- 写好了、等用户挑的内容
  reading TEXT,                               -- 等用户挑时，这一支读到了哪里，JSON
  absorbed INTEGER NOT NULL DEFAULT 0,        -- 没开口，但读过的内容并回了主干
  point TEXT NOT NULL DEFAULT '',
  source_room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  weight REAL NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;
CREATE INDEX forks_by_agent ON forks(agent_id, created_at);
CREATE INDEX forks_by_room ON forks(room_id);

CREATE TABLE posts (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  author TEXT,                                -- 发言时的名字，空表示用户
  kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'host', 'partial')),
  text TEXT NOT NULL,
  fork_id TEXT REFERENCES forks(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (room_id, seq)
) STRICT;

-- 成员的主干。只追加；整理后，被取代的段落指向取代它们的笔记。
CREATE TABLE segments (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('talk', 'note')),
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  fork_id TEXT REFERENCES forks(id) ON DELETE SET NULL,
  input TEXT NOT NULL,
  output TEXT NOT NULL,
  folded_into TEXT REFERENCES segments(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX segments_by_agent ON segments(agent_id, position);
`]

/**
 * 占用数据库，保证同一文件只有一个服务进程，与端口无关。
 * 借用 SQLite 在旁边的 .lock 文件上的独占锁：进程无论怎样退出，操作系统都会释放。
 * 返回值须一直持有到进程结束。
 */
export function lockDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true })
  closeSync(openSync(path, 'a'))
  // 先解析符号链接，避免同一文件经不同路径得到两把锁。
  const lock = new DatabaseSync(`${realpathSync(path)}.lock`)
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;')
  } catch (error) {
    lock.close()
    if ((error as { errcode?: number }).errcode === 5) throw new Error('这个数据库正被另一个 Fellowry 进程使用')
    throw error
  }
  return lock
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;')
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (user_version > MIGRATIONS.length) {
    db.close()
    throw new Error(`数据库版本 ${user_version} 比程序支持的 ${MIGRATIONS.length} 新，请更新程序`)
  }
  for (const [index, sql] of MIGRATIONS.entries()) {
    if (index >= user_version) db.exec(`BEGIN IMMEDIATE; ${sql} PRAGMA user_version = ${index + 1}; COMMIT;`)
  }
  return db
}
