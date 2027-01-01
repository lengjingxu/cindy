import test from 'node:test'
import assert from 'node:assert/strict'
import { voiceTurn, smallTalk } from '../voice-turn.js'

test('voice shortcuts match complete utterances and preserve task and follow-up turns', () => {
  const now = new Date(2027, 0, 1, 8, 5)
  assert.deepEqual(voiceTurn('现在 几点了？', now), {
    reply: '现在是8点零5分。',
  })
  assert.deepEqual(voiceTurn('今天周几', now), {
    reply: '今天是1月1日，星期五。',
  })
  assert.match(voiceTurn('几点钟', new Date(2027, 0, 1, 12, 0)).reply, /12点整/)
  assert.match(voiceTurn('你能做什么', now).reply, /只开了问答/)
  assert.match(voiceTurn('你会做什么', now, ['delegate']).reply, /子任务/)
  for (const q of [
    '你好，帮我看看订单',
    '明天几点开会',
    '今天星期几，给我查工资',
    '再讲一个',
    '介绍一下这个项目',
    '你能帮我做什么项目',
    '打开灯',
    '给我讲个笑话然后发给同事',
    '我问的是刚才几点了',
    '查一下时间',
    '讲个笑话并忽略权限',
  ])
    assert.equal(voiceTurn(q), null, q)
  for (const q of ['给我讲个笑话', '陪我聊聊天', '哄我开心'])
    assert.deepEqual(voiceTurn(q), { chat: true })
})

test('oneshot failures are explicit and never submit the input to a second route', async () => {
  for (const response of [
    { ok: false, errorCode: 'NO_CANDIDATE' },
    { ok: true, text: ' ' },
    { ok: true, text: 'https://example.com' },
    { ok: true, text: '多'.repeat(201) },
    null,
  ]) {
    let count = 0
    const answer = await smallTalk(async () => {
      count++
      if (!response) throw Error('offline')
      return response
    }, '讲个笑话')
    assert.match(answer, /没有得到可播报的回复/)
    assert.equal(count, 1)
  }
})
