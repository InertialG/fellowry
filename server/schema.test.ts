import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { MIGRATIONS, openDatabase } from './schema.ts'
import { Store } from './store.ts'
import { tempDb } from './test-server.ts'

test('阶段一的数据库升级后内容还在，并可使用经验', (t) => {
  const path = tempDb(t)
  const old = new DatabaseSync(path)
  old.exec(`${MIGRATIONS[0]} PRAGMA user_version = 1;
    INSERT INTO agents (id, name, intro, instructions, model_id, created_at) VALUES ('a', '甲', '', '', 'sim-brief', 1);
    INSERT INTO threads (id, title, background, created_at) VALUES ('t', '旧讨论', '旧背景', 1);
    INSERT INTO memberships VALUES ('t', 'a', 1);
    INSERT INTO messages (id, thread_id, seq, text, created_at) VALUES ('m', 't', 1, '旧问题', 1);
    INSERT INTO turns (id, thread_id, operation_id, version, target_id, target_config_version, question_id, history_ids, status, created_at)
      VALUES ('u', 't', 'op', 1, 'a', 1, 'm', '[]', 'failed', 1);
    INSERT INTO runs (id, turn_id, step, agent_id, config_version, provider, model, status) VALUES ('r', 'u', 1, 'a', 1, 'p', 'm', 'failed');`)
  old.close()

  const db = openDatabase(path)
  t.after(() => db.close())
  const store = new Store(db)
  const detail = store.threadDetail('t')
  assert.deepEqual([detail.background, detail.messages[0]!.text, detail.latestTurn!.provided], ['旧背景', '旧问题', []])
  store.createExperience({ text: '经验', ownerId: 'a', sourceMessageId: 'm' })
  assert.equal(store.preview('t', { agentId: 'a', text: '问' }).experiences.length, 1)
})

test('删除后，正文不再留在数据库文件里', (t) => {
  const path = tempDb(t)
  const db = openDatabase(path)
  t.after(() => db.close())
  const store = new Store(db)
  const onDisk = (text: string) => readdirSync(dirname(path)).some((name) => readFileSync(join(dirname(path), name)).includes(text))
  const thread = store.createThread({ title: '机密标题', background: '机密背景' })
  const item = store.createExperience({ text: '机密经验', ownerId: null })
  assert.equal(onDisk('机密经验') && onDisk('机密背景'), true)
  store.deleteExperience(item.id, 1)
  assert.equal(onDisk('机密经验'), false)
  store.deleteThread(thread.id, [])
  assert.equal(onDisk('机密背景') || onDisk('机密标题'), false)
})
