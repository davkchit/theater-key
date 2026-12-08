import { randomUUID } from 'node:crypto'
import { leadLetter } from './mail.mjs'

const API = 'https://api.tracker.yandex.net/v3'
const TRACKER = 'https://tracker.yandex.ru'
const RETRY_MS = [60e3, 5 * 60e3, 15 * 60e3, 60 * 60e3]
const NOTICE = {
  new: '📩 Новая заявка',
  more: '➕ Дополнение к заявке',
  nudge: '⏰ По заявке ждут звонка',
  cancel: '❌ Клиент отменил заявку',
  feedback: '💬 Новый отзыв',
}

export function trackerLead(lead, kind, at) {
  const { subject, text } = leadLetter(lead, kind, at)
  return { reference: lead.id, kind, at, summary: subject.slice(0, 250), description: text }
}

export function trackerFeedback({ text, at, chatId }) {
  const source = /^w[a-z0-9]+$/.test(String(chatId)) ? 'Чат на сайте' : 'Telegram-бот'
  return { reference: randomUUID(), kind: 'feedback', at, summary: 'Отзыв о театре', description: `${source} · ${at}\n\n${text}` }
}

export function createTracker({ env, store, log, sendNotice, fetchTracker = fetch, now = Date.now }) {
  const enabled = env.LEADS_CHANNEL === 'tracker'
  const queue = (env.TRACKER_QUEUE || '').trim()
  const orgId = (env.TRACKER_ORG_ID || '').trim()
  const orgType = env.TRACKER_ORG_TYPE || 'cloud'
  const token = (env.TRACKER_OAUTH_TOKEN || '').trim()
  const chats = [...new Set((env.TG_NOTIFY_CHAT || '').split(',').map((c) => c.trim()).filter(Boolean))]
  if (enabled && (!/^[A-Z][A-Z0-9_]*$/.test(queue) || !orgId || !token || !['cloud', '360'].includes(orgType))) {
    throw new Error('для LEADS_CHANNEL=tracker нужны TRACKER_QUEUE, TRACKER_ORG_ID, TRACKER_OAUTH_TOKEN и TRACKER_ORG_TYPE=cloud или 360')
  }
  if (enabled && (!sendNotice || !chats.length)) {
    throw new Error('для LEADS_CHANNEL=tracker нужны TG_NOTIFY_TOKEN и TG_NOTIFY_CHAT')
  }
  const headers = {
    Authorization: 'OAuth ' + token,
    [orgType === 'cloud' ? 'X-Cloud-Org-ID' : 'X-Org-ID']: orgId,
    'Content-Type': 'application/json',
  }
  let publishing = false
  let notifying = false
  let summarizing = false

  async function request(method, resource, body, allowConflict = false) {
    let response
    try {
      response = await fetchTracker(API + resource, {
        method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000), redirect: 'error',
      })
    } catch {
      throw new Error('API недоступен')
    }
    if (!response.ok) {
      await response.body?.cancel()
      if (allowConflict && response.status === 409) return null
      throw new Error('HTTP ' + response.status)
    }
    if (method === 'PATCH') {
      await response.body?.cancel()
      return
    }
    try { return await response.json() } catch { throw new Error('некорректный ответ API') }
  }

  async function publishJob(job) {
    const tag = 'kluch-' + job.reference.toLowerCase()
    let key = store.trackerKey(job.reference)
    let createdHere = false
    if (!key) {
      const tags = [tag, job.kind === 'feedback' ? 'отзыв' : 'заявка']
      if (job.kind === 'cancel') tags.push('отменена-клиентом')
      const created = await request('POST', '/issues?notify=false', {
        queue, unique: tag, tags, summary: job.summary, description: job.description,
      }, true)
      if (created === null) {
        // A previous POST may have committed just before the connection dropped.
        const matches = await request('POST', '/issues/_search?perPage=2', { filter: { queue, tags: tag } })
        if (matches?.length !== 1 || !matches[0].tags?.includes(tag)) throw new Error('карточка ещё не найдена по метке')
        key = matches[0].key
      } else {
        key = created?.key
        createdHere = true
      }
    }
    if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new Error('некорректный ключ карточки')
    if (!createdHere && job.kind !== 'new' && job.kind !== 'feedback') {
      const changes = { description: job.description }
      if (job.kind === 'cancel') changes.tags = { add: ['отменена-клиентом'] }
      await request('PATCH', '/issues/' + key, changes)
    }
    return key
  }

  function retry(job) {
    store.trackerRetry(job.id, job.tries + 1, now() + RETRY_MS[Math.min(job.tries, RETRY_MS.length - 1)])
  }

  async function publish() {
    if (publishing) return
    publishing = true
    try {
      for (const job of store.dueTracker(now())) {
        try {
          store.trackerSaved(job.id, await publishJob(job))
        } catch (e) {
          retry(job)
          log('Трекер: карточка в очереди ·', job.id, '·', e.message)
        }
      }
    } finally {
      publishing = false
    }
  }

  async function notifyChats(text, sent, save) {
    for (const chat of chats) {
      if (sent.includes(chat)) continue
      if (await sendNotice(chat, text)) {
        sent.push(chat)
        save(sent)
      }
    }
    return chats.every((chat) => sent.includes(chat))
  }

  async function notify() {
    if (notifying) return
    notifying = true
    try {
      for (const job of store.dueTrackerNotices(now())) {
        const text = `${NOTICE[job.kind]}\n${TRACKER}/${job.issue_key}`
        const sent = JSON.parse(job.notified_chats)
        try {
          if (await notifyChats(text, sent, (progress) => store.trackerNoticeProgress(job.id, progress))) {
            store.trackerNotified(job.id, now())
            continue
          }
        } catch {
          // Previously acknowledged chats remain recorded if a later chat fails.
        }
        retry(job)
        log('Трекер: уведомление ждёт повторной отправки ·', job.id)
      }
    } finally {
      notifying = false
    }
  }

  async function flush() {
    if (!enabled) return
    try {
      await Promise.all([publish().then(notify), notify()])
    } catch (e) {
      log('Трекер: ошибка обработки очереди ·', e.message)
    }
  }

  function start() {
    if (!enabled) return
    void flush()
    setInterval(flush, 30e3).unref()
  }

  async function weekly(week, from, to) {
    if (!enabled || summarizing) return
    summarizing = true
    try {
      const last = store.getKv('trackerWeekly')
      const sent = last?.week === week ? last.sent : []
      if (chats.every((chat) => sent.includes(chat))) return
      const counts = store.trackerWeek(from, to)
      const pending = store.trackerPending()
      const text = [
        'Театр «Ключ» за прошлую неделю',
        `Новые заявки: ${counts.leads}`,
        `Отзывы: ${counts.feedback}`,
        `Отмены: ${counts.cancelled}`,
        ...(pending ? [`Ожидают записи в Трекер: ${pending}`] : []),
        `${TRACKER}/queues/${queue}`,
      ].join('\n')
      const delivered = await notifyChats(text, sent, (progress) => store.putKv('trackerWeekly', { week, sent: progress }))
      if (!delivered) log('Трекер: недельная сводка ждёт повторной отправки')
    } catch {
      log('Трекер: недельная сводка ждёт повторной отправки')
    } finally {
      summarizing = false
    }
  }

  return { enabled, flush, start, weekly }
}
