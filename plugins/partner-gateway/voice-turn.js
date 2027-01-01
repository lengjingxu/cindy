import rules from './grants.cjs'

// Only whole, standalone utterances are handled outside the companion thread.
// Neither model output nor a partial command is allowed to choose an action.
function spokenTime(now) {
  const hour = now.getHours()
  const minute = now.getMinutes()
  return (
    '现在是' +
    hour +
    '点' +
    (minute ? (minute < 10 ? '零' : '') + minute + '分' : '整') +
    '。'
  )
}

export function voiceTurn(text, now = new Date(), actions = []) {
  const q = text
    .trim()
    .replace(/[。！？!?]+$/u, '')
    .replace(/\s+/gu, '')
  if (
    /^(?:你好|您好|早上好|晚上好|嗨|在吗|在不在|你在吗|小伴在吗|说话呀|说句话|听得见吗|能听到吗|你能听到我说话吗)$/.test(
      q,
    )
  )
    return { reply: '在呢，我在听。' }
  if (/^(?:现在)?(?:几点(?:钟)?(?:了|啦)?|是什么时间|时间是多少)$/.test(q))
    return { reply: spokenTime(now) }
  if (/^(?:今天|今天是)(?:几号|几月几号|几月几日|星期几|周几|礼拜几)$/.test(q))
    return {
      reply:
        '今天是' +
        (now.getMonth() + 1) +
        '月' +
        now.getDate() +
        '日，星期' +
        '日一二三四五六'[now.getDay()] +
        '。',
    }
  if (/^(?:谢谢|谢谢你|谢谢小伴|多谢)(?:了|啦)?$/.test(q))
    return { reply: '不客气。' }
  if (
    /^(?:给我|请|请给我)?(?:介绍一下)?你(?:在|都|还)?(?:能|会)(?:干|做)(?:些)?什么(?:呢|呀|啊)?$/.test(
      q,
    )
  )
    return {
      reply:
        '我能陪你聊天、报时间，也能把问题交给绑定的伙伴。' +
        (actions.length
          ? '这台设备还可以请伙伴' +
            actions.map((key) => rules.actions[key]).join('、') +
            '。'
          : '这台设备目前只开了问答。'),
    }
  if (
    /^(?:给我|请|请给我|能不能给我)?(?:讲|说|来)(?:个|一个|一则|段|一段)?(?:小?笑话|冷笑话|睡前故事|小故事|绕口令|脑筋急转弯|谜语|鼓励的话|有趣的冷知识)(?:吧|好吗|可以吗)?$/.test(
      q,
    ) ||
    /^(?:我有点无聊|好无聊|我好困|我有点累|我今天很开心|我今天有点累|陪我聊聊天|陪我聊会天|跟我聊聊天|今天心情怎么样|你今天过得怎么样|你喜欢什么颜色|给我打打气|鼓励我一下|哄我开心)$/.test(
      q,
    )
  )
    return { chat: true }
  return null
}

export async function smallTalk(send, text) {
  const response = await send({
    type: 'cindy-request',
    kind: 'oneshot_text',
    prompt: [
      '你是小伴的语音聊天助手。用简体中文自然回应，通常一两句，最多60字。直接说内容，不用标题、网址、表情和格式标记。',
      '只回答下面这一句闲聊。不能执行任务，不能声称已调用任何工具，不冒充真人，不提供个人信息，不推测以前的对话。',
      JSON.stringify({ text }),
    ].join('\n'),
    maxTokens: 160,
  }).catch(() => null)
  const answer =
    response?.ok && typeof response.text === 'string' && response.text.trim()
  if (
    !answer ||
    answer.length > 200 ||
    /(?:https?:\/\/|[<>@]|[\x00-\x09])/.test(answer)
  )
    return '这次快问快答没有得到可播报的回复。'
  return answer
}
