import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { MIGRATIONS, openDatabase } from './schema.ts'
import { Store } from './store.ts'
import { tempDb } from './test-server.ts'

test('旧版本的数据库升级后，成员可以直接用，旧讨论的内容原样保留', (t) => {
  const path = tempDb(t)
  const old = new DatabaseSync(path)
  old.exec(`${MIGRATIONS.slice(0, 5).join('')} PRAGMA user_version = 5;
    INSERT INTO agents (id, name, intro, instructions, model_id, created_at) VALUES ('a', '甲', '', '', 'sim-brief', 1);
    INSERT INTO threads (id, title, background, created_at) VALUES ('t', '旧讨论', '旧背景', 1);
    INSERT INTO memberships VALUES ('t', 'a', 1);`)
  old.close()
  const db = openDatabase(path)
  t.after(() => db.close())
  const store = new Store(db)
  assert.deepEqual(store.agents().map((item) => [item.name, item.demo]), [['甲', 0]])
  store.createRoom({ title: '新讨论', members: [{ agentId: 'a' }] })
  assert.deepEqual(store.rooms().map((item) => item.title), ['新讨论'])
  // 旧讨论还引用着成员，删除成员不能因此失败。
  store.deleteAgent('a')
  assert.equal(store.agents().length, 0)
  assert.equal(db.prepare('SELECT background FROM threads').get()!.background, '旧背景')
})

test('删除后，正文不再留在数据库文件里', (t) => {
  const path = tempDb(t)
  const db = openDatabase(path)
  t.after(() => db.close())
  const store = new Store(db)
  const onDisk = (text: string) => readdirSync(dirname(path)).some((name) => readFileSync(join(dirname(path), name)).includes(text))
  const room = store.createRoom({ title: '机密标题', notice: '机密公告', members: [{ name: '甲' }] })
  const agent = store.members(room.id)[0]!
  const round = store.say(room.id, { operationId: 'a', text: '机密问题' })
  const reading = store.read(room.id, agent.id, { do: 'speak', why: '' })
  store.merge(store.startFork({ agentId: agent.id, kind: 'speak', roomId: room.id, roundId: round.id }), round.id, agent.id, reading, '机密回答', null)
  const secrets = ['机密标题', '机密公告', '机密问题', '机密回答']
  assert.ok(secrets.every(onDisk))
  store.deleteRoom(room.id)
  assert.deepEqual(secrets.filter(onDisk), [])
  assert.equal(store.trunk(agent.id).length, 0)
})
