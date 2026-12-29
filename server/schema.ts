import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 1

const SCHEMA = `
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
`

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
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (user_version === 0) db.exec(`BEGIN IMMEDIATE; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
  else if (user_version !== SCHEMA_VERSION) {
    db.close()
    throw new Error(`数据库版本 ${user_version} 与程序需要的 ${SCHEMA_VERSION} 不符`)
  }
  return db
}
