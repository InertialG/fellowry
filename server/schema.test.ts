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
  assert.deepEqual([detail.background, detail.messages[0]!.text, detail.latestTurn!.status], ['旧背景', '旧问题', 'failed'])
  store.createExperience({ text: '经验', ownerId: 'a', sourceMessageId: 'm' })
  store.createTurn('t', { operationId: 'new', excluded: [], text: '新问题' })
  const claimed = store.claim(store.queuedRuns()[0]!)!
  assert.deepEqual(claimed.call.kind === 'reply' && claimed.call.request.experiences, ['经验'])
})

test('阶段二的数据库升级后，旧回答带入过的经验仍能看到', (t) => {
  const path = tempDb(t)
  const old = new DatabaseSync(path)
  old.exec(`${MIGRATIONS.slice(0, 3).join('')} PRAGMA user_version = 3;
    INSERT INTO agents (id, name, intro, instructions, model_id, created_at) VALUES ('a', '甲', '', '', 'sim-brief', 1);
    INSERT INTO threads (id, title, background, created_at) VALUES ('t', '讨论', '', 1);
    INSERT INTO memberships VALUES ('t', 'a', 1);
    INSERT INTO messages (id, thread_id, seq, text, created_at) VALUES ('m', 't', 1, '问题', 1);
    INSERT INTO experiences (id, text, condition, created_at) VALUES ('e', '做法', '', 1);
    INSERT INTO turns (id, thread_id, operation_id, version, target_id, target_config_version, question_id, history_ids, experiences, status, created_at)
      VALUES ('u', 't', 'op', 1, 'a', 1, 'm', '[]', '[{"id":"e","version":1,"shared":true}]', 'done', 1);
    INSERT INTO runs (id, turn_id, step, agent_id, config_version, provider, model, status) VALUES ('r', 'u', 1, 'a', 1, 'p', 'm', 'done');
    INSERT INTO messages (id, thread_id, seq, agent_id, run_id, text, created_at) VALUES ('n', 't', 2, 'a', 'r', '回答', 2);`)
  old.close()
  const db = openDatabase(path)
  t.after(() => db.close())
  const store = new Store(db)
  assert.deepEqual(store.threadDetail('t').messages[1]!.provided, [{ id: 'e', shared: true, state: 'same', text: '做法' }])
  assert.equal(store.describeExperiences()[0]!.uses, 1)
  // 旧讨论不会在升级后自己开始总结。
  assert.equal(store.nextReflectionAt(), null)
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
