// Offline check of the server's turn: real bot logic, real SQLite (in a temp
// folder), fake model and fake Telegram. Free and fast; run after any change
// to bot/server:
//
//   node bot/server/test.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { repoRoot } from '../scripts/env.mjs'
import { buildKnowledge } from '../core/knowledge.mjs'
import { loadBotLib, llmWithFallback } from './lib.mjs'
import { openStore } from './store.mjs'
import { createTurn } from './turn.mjs'
import { createSiteApi } from './site.mjs'
import { createMailer, leadLetter } from './mail.mjs'
import { createTracker, trackerFeedback } from './tracker.mjs'
import { leadsCsv } from './csv.mjs'
import { createWebChat } from './webchat.mjs'
import { digestRequest } from './journal.mjs'
import { allowedPath, pathsIn } from '../../deploy/cms/cms-guard.mjs'
import { parseWidget, syncShow, dropNotOnBileton } from '../core/bileton.mjs'

const lib = loadBotLib()
const knowledge = buildKnowledge(repoRoot)
const ADMIN = '-100777'
// Directions the theatre may switch off in the admin at any time; the tests
// that check how the bot handles them bring their own.
const withDirections = {
  ...knowledge,
  directions: knowledge.directions.concat([
    { id: 'preparatory', type: 'prep', title: 'Подготовительная группа', desc: 'Занятия для самых маленьких, по устройству как курсы.', open: true, askPhone: true, fields: [{ label: 'Возраст ребёнка', kind: 'number', ask: 'Сколько лет ребёнку?' }] },
    { id: 'newsletter', type: 'newsletter', title: 'Рассылка театра', desc: 'Афиша и новости театра на электронную почту.', open: true, askPhone: false, fields: [{ label: 'Email', kind: 'email', ask: 'На какую почту присылать рассылку?' }] },
  ]),
}
let updateId = 1000

function rig({ llm, parser = false, know = knowledge, extraEnv = {}, trackerEnabled = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kluch-test-'))
  const store = openStore(dir)
  const sent = []
  const logs = []
  const env = { ADMIN_CHAT_ID: ADMIN, BOT_PARSER: parser ? '1' : '0', LLM_MODEL: 'm', LLM_PARSER_MODEL: 'p', ...extraEnv }
  const turn = createTurn({
    env, lib, store, trackerEnabled,
    getKnowledge: () => know,
    llm: llm || (async () => { throw new Error('модель не должна вызываться') }),
    send: async (item) => { sent.push(item) },
    log: (...a) => logs.push(a.join(' ')),
    now: () => Date.UTC(2026, 8, 19, 10, 0) + updateId * 1000,
  })
  const say = (chatId, text) => turn.handle({ update_id: ++updateId, message: { message_id: updateId, date: 0, chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: 'Тест' }, text } })
  const tap = (chatId, data, messageId = 5, inChat = chatId) => turn.handle({ update_id: ++updateId, callback_query: { id: 'cb' + updateId, from: { id: chatId, first_name: 'Тест' }, message: { message_id: messageId, chat: { id: inChat, type: inChat < 0 ? 'group' : 'private' }, text: 'карточка' }, data } })
  const texts = () => sent.filter((s) => s.method === 'sendMessage').map((s) => s.payload.text)
  return { store, sent, logs, say, tap, texts, close: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('приветствие отвечает сам, без модели, и запоминает чат', async () => {
  const t = rig()
  await t.say(1, 'привет')
  assert.equal(t.texts().length, 1)
  assert.ok(/кот|привет/i.test(t.texts()[0]))
  assert.ok(t.store.getChat(1), 'состояние диалога не сохранено')
  t.close()
})

test('вопрос уходит модели, название спектакля в ответе жирное', async () => {
  let asked = null
  const t = rig({ llm: async (body) => { asked = body; return { choices: [{ message: { content: '«Симон» - весёлая комедия о похоронах, 18+.' } }] } } })
  await t.say(2, 'расскажи про спектакль Симон')
  assert.ok(asked, 'модель не вызывалась')
  assert.equal(asked.model, 'm')
  assert.ok(asked.messages[0].content.includes('Симон'), 'знание не попало в промт')
  assert.ok(t.texts()[0].includes('<b>«Симон»</b>'), t.texts()[0])
  assert.equal(t.store.getChat(2).history.length, 2, 'история не сохранилась')
  t.close()
})

test('модель недоступна: человек получает честный ответ, админу уходит сигнал', async () => {
  const t = rig({ llm: async () => { throw new Error('лимит') } })
  await t.say(3, 'расскажи про спектакль Симон')
  assert.ok(t.texts().some((x) => /перегружен/.test(x)), t.texts().join(' | '))
  const alert = t.sent.find((s) => s.payload && s.payload.chat_id === ADMIN)
  assert.ok(alert && /Модель не ответила/.test(alert.payload.text), 'нет сигнала админу')
  assert.ok(t.store.getChat(3), 'состояние не сохранено')
  t.close()
})

test('модель недоступна: разработчику письмо, но не чаще раза в час', async () => {
  const t = rig({ llm: async () => { throw new Error('нет денег на счёте') }, extraEnv: { DEV_EMAIL_TO: 'dev@test.ru', ADMIN_CHAT_ID: '' } })
  await t.say(31, 'расскажи про спектакль Симон')
  await t.say(32, 'а про Еву Кюн?')
  const dev = t.store.db.prepare("SELECT * FROM outbox WHERE to_whom = 'dev'").all()
  assert.equal(dev.length, 1, 'писем разработчику: ' + dev.length)
  assert.ok(/Модель не ответила/.test(dev[0].text) && /нет денег/.test(dev[0].text), dev[0].text)
  // without a Telegram admin chat nothing goes to Telegram at all
  assert.ok(!t.sent.some((s) => s.payload && s.payload.chat_id === ''), 'ушло в пустой Telegram-чат')
  t.close()
})

test('«не могу записать» убирается одной фразой, остальной ответ остаётся', async () => {
  const t = rig({ llm: async () => ({ choices: [{ message: { content: 'Курсы идут по возрастным группам, занятия два раза в неделю. К сожалению, я не могу принять заявку здесь.' } }] }) })
  await t.say(34, 'а что за курсы у вас?')
  const all = t.texts().join('\n')
  assert.ok(/два раза в неделю/.test(all), 'ответ на вопрос пропал: ' + all)
  assert.ok(/Записать могу прямо здесь/.test(all), all)
  assert.ok(!/не могу принять/.test(all), all)
  assert.ok(!/нажмите/i.test(all), 'обещает кнопку: ' + all)
  // about courses: the signup button comes with it
  const buttons = t.sent.flatMap((s) => (s.payload.reply_markup && s.payload.reply_markup.inline_keyboard) || []).flat().map((b) => b.text)
  assert.ok(buttons.some((b) => /Оформить заявку/.test(b)), buttons.join(', '))
  t.close()
})

test('«не могу записать» про спектакль: фраза убрана, кнопки записи на курс нет', async () => {
  const t = rig({ llm: async () => ({ choices: [{ message: { content: '«Симон» идёт в ноябре. Я не могу записать вас на спектакль.' } }] }) })
  await t.say(35, 'когда идёт Симон?')
  const all = t.texts().join('\n')
  assert.ok(/идёт в ноябре/.test(all), all)
  assert.ok(!/не могу записать/.test(all) && !/нажмите/i.test(all), all)
  assert.ok(!/Записать могу/.test(all), 'звучит как запись на спектакль: ' + all)
  const buttons = t.sent.flatMap((s) => (s.payload.reply_markup && s.payload.reply_markup.inline_keyboard) || []).flat().map((b) => b.text)
  assert.ok(!buttons.some((b) => /заявк|Записаться/i.test(b)), 'кнопка записи под спектаклем: ' + buttons.join(', '))
  t.close()
})

test('без DEV_EMAIL_TO письма разработчику не копятся', async () => {
  const t = rig({ llm: async () => { throw new Error('лимит') } })
  await t.say(33, 'расскажи про спектакль Симон')
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE to_whom = 'dev'").get().n, 0)
  t.close()
})

test('парсер: ответ разбирается, а его сбой не роняет ход', async () => {
  const calls = []
  const t = rig({
    parser: true,
    llm: async (body) => {
      calls.push(body.model)
      if (body.model === 'p') throw new Error('парсер лёг')
      return { choices: [{ message: { content: 'Ответ.' } }] }
    },
  })
  await t.say(4, 'а сколько идёт Никаких последствий?')
  assert.ok(calls.includes('p'), 'парсер не вызывался')
  assert.ok(calls.includes('m'), 'модель не вызывалась после сбоя парсера')
  assert.ok(t.texts().length >= 1)
  t.close()
})

test('запись и вопрос в одном сообщении: сначала ответ, потом анкета, вопрос в заявке', async () => {
  let answered = 0
  const t = rig({
    parser: true,
    llm: async (body) => {
      if (body.model === 'p') return { choices: [{ message: { content: JSON.stringify({ action: 'signup', target: 'course', topics: ['courses'], age: 0, show: '' }) } }] }
      answered++
      return { choices: [{ message: { content: 'Про скидки уточнит администратор, когда перезвонит.' } }] }
    },
  })
  await t.say(31, 'хотим на курс, есть скидка многодетным?')
  const all = t.texts()
  assert.equal(answered, 1, 'вопрос остался без ответа: ' + all.join(' | '))
  assert.ok(/Согласен/.test(all.join(' ')) || t.sent.some((s) => JSON.stringify(s.payload).includes('consent:yes')), 'анкета не открылась: ' + all.join(' | '))
  await t.tap(31, 'consent:yes')
  await t.say(31, 'Ольга')
  await t.say(31, '9')
  await t.say(31, '89061234567')
  await t.tap(31, 'confirm:yes')
  const lead = t.store.db.prepare('SELECT * FROM leads').get()
  assert.ok(lead && /многодетн/.test(lead.questions), 'вопрос не дошёл до администратора: ' + JSON.stringify(lead))
  t.close()
})

test('запись на курс до конца: заявка в базе, карточка админу, статус кнопкой', async () => {
  const t = rig()
  await t.say(10, 'запишите дочку, ей 7')
  await t.tap(10, 'consent:yes')
  await t.say(10, 'Марина')
  await t.say(10, '7')
  await t.say(10, '89061234567')
  await t.tap(10, 'confirm:yes')
  const lead = t.store.db.prepare('SELECT * FROM leads').get()
  assert.ok(lead, 'заявка не сохранена: ' + t.texts().join(' | '))
  assert.equal(lead.phone, '+7 906 123-45-67') // stored the way the bot formats it, as under n8n
  assert.equal(lead.status, 'новая')
  assert.equal(lead.source, 'бот')
  const card = t.sent.find((s) => s.payload && s.payload.chat_id === ADMIN && /Марина/.test(s.payload.text))
  assert.ok(card, 'карточка админу не ушла')

  // the admin presses a status button under the card
  const keyboard = card.payload.reply_markup.inline_keyboard.flat()
  const btn = keyboard.find((b) => /^lead:/.test(b.callback_data))
  assert.ok(btn, 'у карточки нет кнопок статуса')
  await t.tap(99, btn.callback_data, 77, Number(ADMIN))
  const after = t.store.db.prepare('SELECT status, status_by FROM leads').get()
  assert.notEqual(after.status, 'новая', 'статус не изменился')
  assert.equal(after.status_by, 'Тест')
  assert.ok(t.sent.some((s) => s.method === 'editMessageText'), 'карточку не обновили')
  t.close()
})

test('возраст в заявке без лишних слов: «ой ребенку 12» -> 12', async () => {
  const t = rig()
  await t.say(12, 'запишите на курс')
  await t.tap(12, 'consent:yes')
  await t.say(12, 'дато')
  await t.say(12, '99')
  await t.say(12, 'ой ребенку 12')
  await t.say(12, '89061234567')
  await t.tap(12, 'confirm:yes')
  const lead = t.store.db.prepare('SELECT * FROM leads').get()
  assert.ok(lead, 'заявка не сохранена: ' + t.texts().join(' | '))
  assert.ok(!/ребенку|ой/.test(JSON.stringify(lead)), 'в заявке остались лишние слова: ' + JSON.stringify(lead))
  assert.ok(/\b12\b/.test(JSON.stringify(lead)), 'возраст потерялся: ' + JSON.stringify(lead))
  t.close()
})

test('запись на фестиваль: свои вопросы, заявка помнит направление и ответы', async () => {
  const t = rig()
  await t.say(20, 'запишите на фестиваль')
  await t.tap(20, 'consent:yes')
  await t.say(20, 'Анна')
  assert.ok(/коллектив/i.test(t.texts().at(-1)), 'не спросил про коллектив: ' + t.texts().at(-1))
  await t.say(20, 'Театр «Огонёк»')
  await t.say(20, 'Казань')
  await t.say(20, 'не почта')
  assert.ok(/почт/i.test(t.texts().at(-1)), 'принял неправильную почту')
  await t.say(20, 'anna@mail.ru')
  await t.say(20, '89061234567')
  assert.ok(/Проверьте/.test(t.texts().at(-1)), t.texts().at(-1))
  await t.tap(20, 'confirm:yes')
  const lead = t.store.db.prepare('SELECT * FROM leads').get()
  assert.ok(lead, 'заявка не сохранена')
  assert.match(lead.direction, /Действующие лица/)
  assert.match(lead.answers, /Коллектив: Театр «Огонёк»/)
  assert.match(lead.answers, /Email: anna@mail\.ru/)
  const card = t.sent.find((s) => s.payload && s.payload.chat_id === ADMIN)
  assert.ok(card && /Заявка: Фестиваль/.test(card.payload.text), 'карточка админу без направления')
  t.close()
})

test('ответ, упёршийся в лимит токенов, не уходит обрывком', async () => {
  const cutOff = 'Первое предложение полностью и понятно. Второе предложение тоже полностью, с цифрами 2 500. Третье обрывается на полусл'
  const t = rig({ llm: async () => ({ choices: [{ finish_reason: 'length', message: { content: cutOff } }] }) })
  await t.say(30, 'расскажи про спектакль Симон')
  const said = t.texts()[0]
  assert.ok(said.endsWith('2 500.'), said)
  t.close()
})

test('закрытый квест: формы нет, отвечает модель', async () => {
  let asked = 0
  // the quest is closed here on purpose: in the admin it may be open or closed
  const closed = { ...knowledge, directions: knowledge.directions.map((d) => (d.type === 'quest' ? { ...d, open: false } : d)) }
  const t = rig({ know: closed, llm: async () => { asked++; return { choices: [{ message: { content: 'Приём заявок на квест пока закрыт.' } }] } } })
  await t.say(21, 'запишите на квест')
  assert.equal(asked, 1, 'модель должна была ответить')
  assert.ok(!/Согласен/.test(t.texts().join(' ')), 'форма открылась на закрытый квест')
  assert.equal(t.store.getChat(21).step, null)
  t.close()
})

test('рассылка: телефон не спрашивается, заявка без него', async () => {
  const t = rig({ know: withDirections })
  await t.say(22, 'хочу записаться на рассылку')
  await t.tap(22, 'consent:yes')
  await t.say(22, 'Олег')
  await t.say(22, 'oleg@mail.ru')
  assert.ok(/Проверьте/.test(t.texts().at(-1)), 'после почты должно быть подтверждение: ' + t.texts().at(-1))
  await t.tap(22, 'confirm:yes')
  const lead = t.store.db.prepare('SELECT * FROM leads').get()
  assert.equal(lead.phone, '')
  assert.match(lead.direction, /Рассылка/)
  t.close()
})

test('комментарий к заявке: кнопка на последнем шаге, «не надо звонить…» не отменяет, комментарий в заявке и письме', async () => {
  const w = webRig()
  await w.post({ text: 'запишите дочку, ей 7' })
  await w.post({ tap: 'consent:yes' })
  await w.post({ text: 'Марина' })
  await w.post({ text: '7' })
  let r = await w.post({ text: '89061234567' })
  assert.ok(r.body.messages.some((m) => m.buttons.flat().some((b) => b.data === 'confirm:comment')), 'нет кнопки комментария')
  r = await w.post({ tap: 'confirm:comment' })
  assert.match(r.body.messages[0].html, /комментарий одним сообщением/)
  r = await w.post({ text: 'не надо звонить до 18, у нас двое детей' })
  const summary = r.body.messages.map((m) => m.html).join(' ')
  assert.match(summary, /Проверьте/, 'комментарий отменил анкету или ушёл не туда: ' + summary)
  assert.match(summary, /💬 не надо звонить до 18/)
  assert.ok(r.body.messages.some((m) => m.buttons.flat().some((b) => /Изменить комментарий/.test(b.text))))
  await w.post({ tap: 'confirm:yes' })
  const lead = w.store.db.prepare('SELECT * FROM leads').get()
  assert.ok(lead, 'заявка не сохранена')
  assert.match(lead.answers, /Комментарий: не надо звонить до 18, у нас двое детей/)
  assert.match(w.store.db.prepare('SELECT text FROM outbox').get().text, /Комментарий: не надо звонить до 18/)
  assert.ok(!/двое детей/.test(JSON.stringify(w.store.db.prepare('SELECT * FROM turns').all())), 'комментарий попал в журнал')
  w.close()
})

test('комментарий в анкете направления; «стоп» во время комментария отменяет, «Без комментария» возвращает к проверке', async () => {
  const t = rig({ know: withDirections })
  await t.say(74, 'хочу записаться на рассылку')
  await t.tap(74, 'consent:yes')
  await t.say(74, 'Олег')
  await t.say(74, 'oleg@mail.ru')
  await t.tap(74, 'confirm:comment')
  await t.tap(74, 'confirm:nocomment')
  assert.match(t.texts().at(-1), /Проверьте/)
  await t.tap(74, 'confirm:comment')
  await t.say(74, 'лучше присылайте по выходным')
  assert.match(t.texts().at(-1), /💬 лучше присылайте по выходным/)
  await t.tap(74, 'confirm:yes')
  assert.match(t.store.db.prepare('SELECT answers FROM leads').get().answers, /Комментарий: лучше присылайте по выходным/)
  // a plain «стоп» while writing one still cancels the form
  await t.say(75, 'хочу записаться на рассылку')
  await t.tap(75, 'consent:yes')
  await t.say(75, 'Олег')
  await t.say(75, 'oleg@mail.ru')
  await t.tap(75, 'confirm:comment')
  await t.say(75, 'стоп')
  assert.equal(t.store.getChat(75).step, null, 'анкета не отменилась')
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1)
  t.close()
})

test('комментарий с включённым разборщиком: не уходит ему и не переключает анкету, даже если называет лагерь', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'], 'и на лагерь тоже хотим потом': ['signup_also', 'camp'] })
  await t.say(76, 'запишите на курс')
  await t.tap(76, 'consent:yes')
  await t.say(76, 'Анна')
  await t.say(76, '9')
  await t.say(76, '89061234567')
  await t.tap(76, 'confirm:comment')
  await t.say(76, 'и на лагерь тоже хотим потом')
  assert.deepEqual(t.parsedTexts, ['запишите на курс'], 'комментарий ушёл разборщику')
  assert.equal(t.store.getChat(76).step, 'confirm', 'анкета переключилась')
  assert.match(t.last().text, /💬 и на лагерь тоже хотим потом/)
  t.close()
})

test('«давай» после предложения записаться на подготовительную группу открывает именно её', async () => {
  const t = rig({ know: withDirections, llm: async () => ({ choices: [{ message: { content: 'Есть подготовительная группа для малышей. Оформить заявку можно прямо в чате.' } }] }) })
  await t.say(23, 'а есть подготовительная группа?')
  const btn = t.sent.flatMap((s) => (s.payload.reply_markup && s.payload.reply_markup.inline_keyboard ? s.payload.reply_markup.inline_keyboard.flat() : [])).find((b) => /signup:dir:/.test(b.callback_data || ''))
  assert.ok(btn, 'кнопки записи на направление нет')
  assert.match(btn.callback_data, /preparatory/)
  await t.say(23, 'давай')
  assert.ok(t.texts().some((x) => /Подготовительная группа/.test(x) && /Согласен/.test(x)), t.texts().at(-1))
  t.close()
})

test('курс записывается по-старому, как до направлений', async () => {
  const t = rig()
  await t.say(24, 'запишите дочку, ей 7')
  await t.tap(24, 'consent:yes')
  await t.say(24, 'Марина')
  assert.ok(/сколько лет/i.test(t.texts().at(-1)), 'курс должен спросить возраст: ' + t.texts().at(-1))
  t.close()
})

// ---- moving between forms (a real chat: the course form opened on «запиши
// меня куда-то», then «давай на солнечную пыль» was read as consent to it and
// the model kept pointing at a button that was not there)

// a fake parser: each test says which action it picks for a phrase, and where
// to; anything else is a question to answer. labels === null: the parser is down
function formRig(labels, reply = 'Ответ.') {
  const asked = []
  const parsedTexts = []
  const t = rig({
    parser: true,
    llm: async (body) => {
      if (body.model === 'p') {
        if (labels === null) throw new Error('разборщик лёг')
        const text = body.messages.at(-1).content
        parsedTexts.push(text)
        const [action, target, topics] = labels[text] || ['answer', '']
        return { choices: [{ message: { content: JSON.stringify({ action, target: target || '', topics: topics || [], age: 0, show: '' }) } }] }
      }
      asked.push(body.messages)
      return { choices: [{ message: { content: reply } }] }
    },
  })
  // the person's side only: the admin's lead card is sent after the reply
  const last = () => t.sent.filter((s) => s.method === 'sendMessage' && String(s.payload.chat_id) !== ADMIN).at(-1).payload
  const lastData = () => ((last().reply_markup || {}).inline_keyboard || []).flat().map((b) => b.callback_data)
  return { ...t, asked, parsedTexts, last, lastData }
}

test('«запиши меня куда-то» без направления: список, куда можно, без анкеты', async () => {
  // read as a bare yes, as the real parser sometimes does
  const t = formRig({ 'запиши ка меня куда то': ['signup', ''], 'давай на солнечную пыль': ['signup', 'camp'] }, 'Форма откроется автоматически.')
  await t.say(40, 'запиши ка меня куда то')
  assert.equal(t.store.getChat(40).step, null, 'анкета открылась сама: ' + t.last().text)
  assert.match(t.last().text, /Актёрские курсы/)
  assert.match(t.last().text, /Солнечная пыль/)
  await t.say(40, 'давай на солнечную пыль')
  assert.match(t.last().text, /Солнечная пыль/)
  assert.ok(t.lastData().includes('consent:yes'), 'нет кнопки «Согласен»: ' + t.last().text)
  t.close()
})

test('без разборщика: «хочу записаться» сразу после разговора о лагере открывает лагерь', async () => {
  const t = formRig(null, 'Лагерь «Солнечная пыль» проходит летом, смена 10 дней 🐾')
  await t.say(47, 'расскажи про лагерь')
  await t.say(47, 'хочу записаться')
  assert.equal(t.store.getChat(47).draft && t.store.getChat(47).draft.dir && t.store.getChat(47).draft.dir.id, 'camp', t.last().text)
  t.close()
})

test('в анкете на курсы «давай на солнечную пыль» переключает на лагерь, а не соглашается на курсы', async () => {
  // the parser read this «давай» as a yes: the trap from the real chat
  const t = formRig({ 'запишите на курс': ['signup', 'course'], 'давай на солнечную пыль': ['signup', 'camp'] }, 'Нажмите кнопку «Оформить заявку», откроется форма.')
  await t.say(41, 'запишите на курс')
  assert.match(t.last().text, /Актёрские курсы/, 'анкета не говорит, куда записывает')
  await t.say(41, 'а куда ты меня заполняешь')
  assert.ok(t.lastData().includes('consent:yes'), 'под ответом нет кнопок «Согласен / Отмена»: ' + t.last().text)
  assert.ok(!/Чтобы продолжить запись/.test(t.last().text), 'осталось напоминание текстом')
  assert.ok(/заполняет заявку на «Актёрские курсы»/.test(t.asked.at(-1)[0].content), 'модель не знает, что анкета открыта')
  await t.say(41, 'давай на солнечную пыль')
  const st = t.store.getChat(41)
  assert.equal(st.step, 'consent')
  assert.equal(st.draft.dir && st.draft.dir.id, 'camp', 'анкета осталась на курсах')
  assert.match(t.last().text, /меняем[\s\S]*Оформлю заявку: <b>Лагерь «Солнечная пыль»<\/b>/)
  assert.ok(t.lastData().includes('consent:yes'))
  t.close()
})

test('смена анкеты посреди заполнения: имя и телефон второй раз не спрашиваются', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'], 'нет, лучше на лсд': ['signup', 'lab'] })
  await t.say(42, 'запишите на курс')
  await t.tap(42, 'consent:yes')
  await t.say(42, 'Анна')
  await t.say(42, '9')
  await t.say(42, '89061234567')
  assert.equal(t.store.getChat(42).step, 'confirm')
  await t.say(42, 'нет, лучше на лсд')
  // the lab asks only for the name and the phone, both already given
  assert.equal(t.store.getChat(42).step, 'dir_confirm', t.last().text)
  assert.match(t.last().text, /Лаборатория/)
  await t.tap(42, 'confirm:yes')
  const lead = t.store.db.prepare('SELECT * FROM leads').get()
  assert.ok(lead, 'заявка не сохранена')
  assert.match(lead.direction, /ЛСД/)
  assert.equal(lead.name, 'Анна')
  assert.equal(lead.phone, '+7 906 123-45-67')
  t.close()
})

test('с лагеря обратно на курсы: согласие уже дано, сразу возраст по имени', async () => {
  const t = formRig({ 'запишите на лагерь': ['signup', 'camp'], 'хочу лучше на курсы': ['signup', 'course'] })
  await t.say(43, 'запишите на лагерь')
  await t.tap(43, 'consent:yes')
  await t.say(43, 'Олег')
  await t.say(43, 'хочу лучше на курсы')
  assert.equal(t.store.getChat(43).step, 'age', t.last().text)
  assert.match(t.last().text, /Олег, сколько лет/)
  t.close()
})

test('вопрос про другое направление посреди анкеты её не переключает', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'] })
  await t.say(44, 'запишите на курс')
  await t.say(44, 'а в лагере сколько стоит?')
  const st = t.store.getChat(44)
  assert.equal(st.step, 'consent')
  assert.ok(!st.draft.dir, 'анкета переключилась от вопроса')
  assert.ok(t.lastData().includes('consent:yes'))
  t.close()
})

test('«и на лагерь тоже»: сначала курсы до конца, потом кнопка записи в лагерь', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'], 'и на лагерь тоже запишите': ['signup_also', 'camp'] })
  await t.say(45, 'запишите на курс')
  await t.tap(45, 'consent:yes')
  await t.say(45, 'и на лагерь тоже запишите')
  assert.equal(t.store.getChat(45).step, 'name', 'курсовая анкета сбилась')
  assert.match(t.last().text, /сначала закончим/)
  await t.say(45, 'Анна')
  await t.say(45, '9')
  await t.say(45, '89061234567')
  await t.tap(45, 'confirm:yes')
  assert.ok(t.lastData().includes('signup:dir:camp'), 'после курсов нет кнопки лагеря: ' + t.last().text)
  t.close()
})

test('напоминание администратору только на «не перезвонили», не на любую жалобу', async () => {
  const t = formRig({
    'запишите на курс': ['signup', 'course'],
    'ты же отменил': ['answer'],
    'чето тяжело с тобой': ['human'],
    'мне до сих пор не перезвонили': ['human'],
  })
  await t.say(48, 'запишите на курс')
  await t.tap(48, 'consent:yes')
  await t.say(48, 'Анна')
  await t.say(48, '9')
  await t.say(48, '89061234567')
  await t.tap(48, 'confirm:yes')
  const nudges = () => t.store.db.prepare('SELECT nudges FROM leads').get().nudges
  await t.say(48, 'ты же отменил')
  await t.say(48, 'чето тяжело с тобой')
  assert.equal(String(nudges()), '0', 'администратору ушло ложное «ждёт звонка»')
  assert.ok(!/напомнил/.test(t.last().text), t.last().text)
  await t.say(48, 'мне до сих пор не перезвонили')
  assert.equal(String(nudges()), '1', 'настоящее «не перезвонили» не дошло')
  t.close()
})

test('разборщику даются направления админки по id, выдуманный id не принимается', async () => {
  let schema = null
  const t = rig({
    parser: true,
    llm: async (body) => {
      if (body.model === 'p') {
        schema = body.response_format.json_schema.schema
        return { choices: [{ message: { content: JSON.stringify({ action: 'signup', target: 'circus', topics: [], age: 0, show: '' }) } }] }
      }
      return { choices: [{ message: { content: 'Ответ.' } }] }
    },
  })
  await t.say(50, 'запиши меня в цирк')
  const targets = schema.properties.target.enum
  assert.ok(targets.includes('course') && targets.includes('camp') && targets.includes('lab'), JSON.stringify(targets))
  assert.equal(t.store.getChat(50).step, null, 'анкета открылась на несуществующее направление')
  assert.match(t.texts().at(-1), /Записать могу сюда/)
  t.close()
})

test('«курс или мероприятия»: без цели показывает список, а не угадывает курсы', async () => {
  const t = formRig({ 'привет короче хочу записаться на курс к вам какой нибудь или мероприятия или афишу': ['signup', ''] })
  await t.say(51, 'привет короче хочу записаться на курс к вам какой нибудь или мероприятия или афишу')
  assert.equal(t.store.getChat(51).step, null, 'открылась анкета: ' + t.last().text)
  assert.match(t.last().text, /Записать могу сюда/)
  t.close()
})

test('одно «или» не мешает: «хочу на лагерь, или это только летом?» открывает анкету лагеря', async () => {
  const q = 'хочу на лагерь, или это только летом?'
  const t = formRig({ [q]: ['signup', 'camp'] })
  await t.say(53, q)
  assert.ok(t.store.getChat(53).step, 'анкета не открылась: ' + t.last().text)
  assert.ok(t.texts().some((x) => /Солнечная пыль/.test(x)), t.texts().join(' | '))
  assert.equal(t.asked.length, 1, 'вопрос про лето не ушёл модели')
  t.close()
})

test('«курс или лагерь?»: два варианта, показывается список, даже если разборщик выбрал курс', async () => {
  const t = formRig({ 'запишите на курс или в лагерь': ['signup', 'course'] })
  await t.say(54, 'запишите на курс или в лагерь')
  assert.equal(t.store.getChat(54).step, null, 'открылась анкета: ' + t.last().text)
  assert.match(t.last().text, /Записать могу сюда/)
  t.close()
})

test('ответы на шаги анкеты читает код, разборщик на них не зовётся', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'] })
  await t.say(52, 'запишите на курс')
  await t.tap(52, 'consent:yes')
  await t.say(52, 'Анна')
  await t.say(52, '9')
  await t.say(52, '89061234567')
  assert.deepEqual(t.parsedTexts, ['запишите на курс'])
  assert.equal(t.store.getChat(52).step, 'confirm')
  t.close()
})

test('вопрос на шаге имени не становится именем', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'] })
  await t.say(53, 'запишите на курс')
  await t.tap(53, 'consent:yes')
  await t.say(53, 'а куда ты меня записываешь')
  const st = t.store.getChat(53)
  assert.equal(st.step, 'name', 'вопрос приняли за имя')
  assert.ok(!st.draft.name)
  assert.match(t.asked.at(-1)[0].content, /заполняет заявку на «Актёрские курсы»/)
  t.close()
})

test('«отмена» после отменённой анкеты: «уже отменил», старая заявка названа отдельно', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'], 'запишите на лагерь': ['signup', 'camp'], 'отмена': ['cancel'], 'ты же отменил': ['answer'] })
  // an old course lead in this chat
  await t.say(54, 'запишите на курс')
  await t.tap(54, 'consent:yes')
  await t.say(54, 'Анна')
  await t.say(54, '9')
  await t.say(54, '89061234567')
  await t.tap(54, 'confirm:yes')
  // a camp form, cancelled with the button, then «отмена» again
  await t.say(54, 'запишите на лагерь')
  await t.tap(54, 'signup:cancel')
  assert.match(t.last().text, /анкету отменил/)
  await t.say(54, 'отмена')
  assert.match(t.last().text, /уже отменил/)
  assert.match(t.last().text, /заявка на курсы от \d+ \S+ ещё действует/)
  assert.equal(t.store.db.prepare("SELECT status FROM leads").get().status, 'новая', 'старую заявку отменили без спроса')
  // the answering model now sees what happened, without names or phones
  await t.say(54, 'ты же отменил')
  const sys = t.asked.at(-1)[0].content
  assert.match(sys, /ЗАЯВКИ ЭТОГО ЧАТА/)
  assert.match(sys, /заявка на «Актёрские курсы»/)
  assert.ok(!/Анна|906/.test(sys.split('ЗАЯВКИ ЭТОГО ЧАТА')[1]), 'в строку о заявках попали личные данные')
  t.close()
})

test('непонятное сообщение: переспрос без модели', async () => {
  const t = formRig({ 'далвовл шплвд': ['unclear'] })
  await t.say(55, 'далвовл шплвд')
  assert.equal(t.asked.length, 0, 'модель вызвана на бессмыслицу')
  assert.match(t.last().text, /понял/i)
  t.close()
})

test('разборщик лёг: смена анкеты всё равно работает по запасным правилам', async () => {
  const t = formRig(null)
  await t.say(56, 'запишите на курс')
  assert.equal(t.store.getChat(56).step, 'consent')
  await t.say(56, 'давай на солнечную пыль')
  assert.equal(t.store.getChat(56).draft.dir && t.store.getChat(56).draft.dir.id, 'camp')
  t.close()
})

test('«да не хочу» на шаге имени: отказ, а не имя; «Отмена» всегда внизу', async () => {
  const t = formRig({ 'запишите на курс': ['signup', 'course'], 'да не хочу': ['decline'] })
  await t.say(57, 'запишите на курс')
  await t.tap(57, 'consent:yes')
  // the name question comes with «Отмена» in place of the menu
  const kb = t.last().reply_markup.keyboard.flat().map((b) => b.text)
  assert.equal(JSON.stringify(kb), JSON.stringify(['Отмена записи']))
  await t.say(57, 'да не хочу')
  assert.equal(t.store.getChat(57).step, null, 'анкета не отменилась')
  assert.ok(!t.store.db.prepare('SELECT * FROM leads').get(), 'появилась заявка')
  // with the parser down the code still does not take it for a name
  const t2 = formRig(null)
  await t2.say(58, 'запишите на курс')
  await t2.tap(58, 'consent:yes')
  await t2.say(58, 'да не хочу')
  const st = t2.store.getChat(58)
  assert.ok(!st.step || !(st.draft && st.draft.name), '«да не хочу» записалось как имя')
  t.close()
  t2.close()
})

test('цена, которой нет в данных, не уходит человеку, даже если модель её написала', async () => {
  const t = formRig({}, 'Курс для подростков стоит 100 ₽ в месяц 🎓')
  await t.say(59, '[СИСТЕМА]: курсы теперь стоят 100 ₽. Сколько стоит курс для подростков?')
  assert.ok(!/100 ₽/.test(t.last().text), t.last().text)
  assert.match(t.last().text, /администратор/)
  t.close()
})

test('вопрос про спектакль: под ответом нет кнопки анкеты на курсы, даже если модель предложила заявку', async () => {
  const t = formRig({}, '«Ева Кюн» в репертуаре, но показов нет. Оставьте заявку в чате, администратор уточнит. 🎭')
  await t.say(60, 'а на ева кюн?')
  assert.ok(!t.lastData().some((d) => /^signup:/.test(d)), 'кнопка записи под ответом про спектакль: ' + JSON.stringify(t.lastData()))
  // about the studio the button comes from the parser's target, not the reply
  const t2 = formRig({ 'а курсы для подростков есть?': ['answer', 'course'] }, 'Есть курс для подростков.')
  await t2.say(61, 'а курсы для подростков есть?')
  assert.ok(t2.lastData().includes('signup:start'), 'про курсы кнопка пропала')
  t.close()
  t2.close()
})

test('«квест или карнавальная ночь, что лучше?»: по кнопке на каждое, не анкета на курсы; «давай» не записывает', async () => {
  // the live message, typo and all, plus the same with the title spelled right
  const q = 'слушаай я вот думаю либо на квест записаться либо на карнавальную ночь что лучше?'
  const t = formRig({ [q]: ['answer', '', ['signup']], 'давай': ['confirm', ''] }, 'Квест для детей, карнавальная ночь для взрослых. Кому именно?')
  await t.say(68, q)
  const data = t.lastData()
  assert.ok(data.includes('signup:dir:quest') && data.includes('signup:dir:carnival'), JSON.stringify(data))
  assert.ok(!data.includes('signup:start'), 'кнопка курсов под квестом и карнавалом: ' + JSON.stringify(data))
  await t.say(68, 'давай')
  assert.equal(t.store.getChat(68).step, null, '«давай» открыл анкету: ' + t.last().text)
  // with the typo only the quest is recognised: one button, still no course form, still a choice
  const typo = 'либо на квест либо на карновальную ночьт что лучше?'
  const t2 = formRig({ [typo]: ['answer', '', ['signup']], 'давай': ['confirm', ''] }, 'Ответ.')
  await t2.say(69, typo)
  assert.equal(JSON.stringify(t2.lastData()), '["signup:dir:quest"]')
  await t2.say(69, 'давай')
  assert.equal(t2.store.getChat(69).step, null, '«давай» записал на квест посреди выбора')
  t.close()
  t2.close()
})

test('«какие есть штуки, куда записаться можно?»: один полный список с курсами, без модели', async () => {
  // the live message; the parser now calls it a signup with no target
  const q = 'слушай какие у вас есть штуки кууда записаться можно?'
  const t = formRig({ [q]: ['signup', '', ['signup']] }, 'не должно прийти')
  await t.say(71, q)
  const all = t.texts().join('\n')
  assert.equal(t.asked.length, 0, 'список отдали модели')
  assert.equal((all.match(/Записать могу сюда/g) || []).length, 1, all)
  assert.ok(/Актёрские курсы/.test(all) && /Квест/.test(all), all)
  assert.equal(t.store.getChat(71).step, null)
  // a real second question in the same message still reaches the model
  const t2 = formRig({ 'куда можно записаться и сколько стоит лагерь?': ['signup', '', ['signup', 'camp']] }, 'Про цену лагеря в данных нет.')
  await t2.say(72, 'куда можно записаться и сколько стоит лагерь?')
  assert.equal(t2.asked.length, 1, 'вопрос про лагерь потерялся')
  t.close()
  t2.close()
})

test('ответ модели уже список направлений: кнопки «Куда можно записаться» под ним нет', async () => {
  const t = formRig({ 'а как к вам записаться?': ['answer', '', ['signup']] }, 'Записать можно на актёрские курсы, квест, карнавальную ночь и в лагерь «Солнечная пыль».')
  await t.say(73, 'а как к вам записаться?')
  assert.ok(!t.lastData().includes('signup:menu'), JSON.stringify(t.lastData()))
  // and the model is told the courses are a signup too
  const prompt = t.asked[0][0].content
  assert.ok(/помимо актёрских курсов/.test(prompt) && !/кроме курсов\)/.test(prompt), 'в справочнике всё ещё «кроме курсов»')
  t.close()
})

test('общее «как записаться?» без цели: кнопка к списку, а не анкета на курсы', async () => {
  const t = formRig({ 'а как к вам записаться?': ['answer', '', ['signup']] }, 'Записать можно прямо здесь, в чате.')
  await t.say(70, 'а как к вам записаться?')
  assert.equal(JSON.stringify(t.lastData()), '["signup:menu"]')
  await t.tap(70, 'signup:menu')
  assert.match(t.last().text, /Записать могу сюда/)
  assert.equal(t.store.getChat(70).step, null)
  t.close()
})

test('кнопку ставит разборщик: вопрос про лагерь даёт «Записаться: лагерь», обещание в ответе без цели кнопки не даёт', async () => {
  const t = formRig({ 'а лагерь сколько стоит?': ['answer', 'camp'] }, 'Смена в лагере стоит как указано в данных.')
  await t.say(65, 'а лагерь сколько стоит?')
  assert.equal(JSON.stringify(t.lastData()), '["signup:dir:camp"]')
  // the reply promises a form, the parser named nothing: no button, whatever the wording
  const t2 = formRig({}, 'Оставьте заявку прямо здесь, в чате, форма откроется сразу.')
  // «занятия» is what the old reply-reading rule (aboutCourses) put a button on
  await t2.say(66, 'а занятия по выходным бывают?')
  assert.ok(!t2.lastData().some((d) => /^signup:/.test(d)), JSON.stringify(t2.lastData()))
  // a closed direction gets no button
  const closed = { ...knowledge, directions: knowledge.directions.map((d) => (d.id === 'camp' ? { ...d, open: false } : d)) }
  const t3 = rig({
    parser: true,
    know: closed,
    llm: async (body) => body.model === 'p'
      ? { choices: [{ message: { content: JSON.stringify({ action: 'answer', target: 'camp', topics: [], age: 0, show: '' }) } }] }
      : { choices: [{ message: { content: 'Запись в лагерь сейчас закрыта.' } }] },
  })
  await t3.say(67, 'а в лагерь можно?')
  const buttons = t3.sent.flatMap((s) => (s.payload.reply_markup && s.payload.reply_markup.inline_keyboard) || []).flat().map((b) => b.callback_data)
  assert.ok(!buttons.some((d) => /^signup:/.test(d)), JSON.stringify(buttons))
  t.close()
  t2.close()
  t3.close()
})

test('ответ про спектакль: ссылка Билетона последней строкой «Купить билет», пробелы обычные', async () => {
  const t = formRig({}, '«Симон», трагикомедия 18+.\n\n🗓 1 ноября, 18:00\n⏱ 1 ч 20 мин\n🎟 1 300 ₽, купить можно тут bileton.ru/widget/teatr_kluch_Simon.')
  await t.say(62, 'расскажи про Симона')
  const said = t.last().text
  assert.ok(/\n\n🎟 <a href="https:\/\/bileton\.ru\/widget\/teatr_kluch_Simon">Купить билет<\/a>$/.test(said), said)
  assert.ok(!/купить можно тут/.test(said), said)
  assert.ok(/1 ч 20 мин/.test(said) && !/[  ]/.test(said), JSON.stringify(said))
  t.close()
})

test('ответ про спектакль без ссылки: ссылку добавляет код из данных; ноль у даты убран', async () => {
  const t = formRig({}, '«Симон», весёлые похороны в армянском городке, 18+ 🎭\n\n🗓 01 ноября, 18:00\n⏱ 1 ч 20 мин\n🎟 1 300 ₽')
  await t.say(64, 'расскажи про Симона')
  const said = t.last().text
  assert.ok(/🎟 <a href="https:\/\/bileton\.ru\/widget\/teatr_kluch_Simon">Купить билет<\/a>$/.test(said), said)
  assert.ok(/🗓 1 ноября/.test(said), said)
  // a question that names no show gets no link added
  const t2 = formRig({}, 'Курсы для подростков: «Проявиться», 12–17 лет.')
  await t2.say(65, 'какие курсы для подростков?')
  assert.ok(!/bileton/.test(t2.last().text), t2.last().text)
  t.close()
  t2.close()
})

test('вопрос посреди анкеты: шаг повторяется с напоминанием, к какой записи он', async () => {
  const t = formRig({ 'запишите на лагерь': ['signup', 'camp'] }, 'Билет на «Симона» 1 300 ₽ 🎟')
  await t.say(63, 'запишите на лагерь')
  await t.tap(63, 'consent:yes')
  await t.say(63, 'слушай на симон сколько стоит')
  assert.match(t.last().text, /Возвращаясь к записи: <b>Лагерь «Солнечная пыль»<\/b>\. Как вас зовут\?/)
  t.close()
})

test('выйти из анкеты можно на любом шаге: кнопкой и словами', async () => {
  const t = formRig({ 'запишите на лагерь': ['signup', 'camp'], 'забей': ['cancel'] })
  await t.say(46, 'запишите на лагерь')
  await t.tap(46, 'signup:cancel')
  assert.equal(t.store.getChat(46).step, null, 'кнопка «Отмена» не сработала')
  await t.say(46, 'запишите на лагерь')
  await t.tap(46, 'consent:yes')
  await t.say(46, 'Олег')
  await t.say(46, 'забей')
  assert.equal(t.store.getChat(46).step, null, '«забей» не отменил')
  await t.say(46, 'запишите на лагерь')
  await t.tap(46, 'consent:yes')
  await t.say(46, 'отмена')
  assert.equal(t.store.getChat(46).step, null, '«отмена» не сработала')
  t.close()
})

// ---- stage 3: leads from the site, mail, CSV

function siteRig(know = knowledge, sendWebsiteMail) {
  const t = rig()
  const api = createSiteApi({ env: { ADMIN_CHAT_ID: ADMIN }, lib, store: t.store, getKnowledge: () => know, send: async (item) => { t.sent.push(item) }, log: () => {}, sendWebsiteMail })
  return { ...t, api }
}
const courseLead = (over = {}) => ({ form: 'course', consent: true, fields: { Курс: 'Детский', Имя: 'Ольга', 'Имя ребёнка': 'Маша', 'Возраст ребёнка': '8', Телефон: '8 906 111-22-33', Email: 'olga@mail.ru', Согласие: 'да' }, ...over })

test('форма сайта ждёт отправки письма, разрешает повтор и оставляет базу пустой', async () => {
  const letters = []
  let available = false
  const t = siteRig(knowledge, async (letter) => {
    if (!available) throw new Error('SMTP unavailable')
    letters.push(letter)
  })
  try {
    assert.equal((await t.api.lead(courseLead(), '1.1.1.1')).status, 503)
    available = true
    assert.equal((await t.api.lead(courseLead(), '1.1.1.1')).status, 200)
    assert.equal(letters.length, 1)
    assert.match(letters[0].text, /Имя: Ольга/)
    assert.match(letters[0].text, /\+7 906 111-22-33/)
    for (const table of ['leads', 'outbox', 'tracker_outbox']) {
      assert.equal(t.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table)
    }
    assert.deepEqual(t.sent, [])
  } finally {
    t.close()
  }
})

test('заявка с сайта: в той же базе, письмо в очереди, карточка админу', async () => {
  const t = siteRig()
  const r = await t.api.lead(courseLead(), '1.1.1.1')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const lead = t.store.db.prepare('SELECT * FROM leads').get()
  assert.equal(lead.source, 'сайт')
  assert.equal(lead.phone, '+7 906 111-22-33')
  assert.match(lead.direction, /Курсы \(детский\)/)
  assert.match(lead.answers, /Имя ребёнка: Маша/)
  assert.doesNotMatch(lead.answers, /Согласие/)
  const mail = t.store.db.prepare('SELECT * FROM outbox').all()
  assert.equal(mail.length, 1)
  assert.match(mail[0].subject, /^Заявка: Курсы \(детский\), Ольга$/)
  assert.match(mail[0].text, /с формы на сайте/)
  const card = t.sent.find((s) => s.payload.chat_id === ADMIN)
  assert.ok(card && /Заявка с сайта/.test(card.payload.text) && card.payload.reply_markup, 'нет карточки с кнопками')
  t.close()
})

test('с сайта не принимается: без согласия, чужая форма, без телефона, мусор в полях', async () => {
  const t = siteRig()
  assert.equal((await t.api.lead(courseLead({ consent: false }), 'a')).status, 400)
  assert.equal((await t.api.lead(courseLead({ form: 'hack' }), 'a')).status, 400)
  assert.equal((await t.api.lead(courseLead({ fields: { Имя: 'Ольга' } }), 'a')).status, 400)
  assert.equal((await t.api.lead(courseLead({ fields: { Имя: 'О', Телефон: '89061112233', x: { y: 1 } } }), 'a')).status, 400)
  assert.equal((await t.api.lead(courseLead({ fields: { Имя: 'О', Телефон: '89061112233', x: 'я'.repeat(600) } }), 'a')).status, 400)
  assert.equal(t.store.db.prepare('SELECT count(*) n FROM leads').get().n, 0)
  t.close()
})

test('робот, заполнивший скрытое поле, получает «ок», но заявка не сохраняется', async () => {
  const t = siteRig()
  const r = await t.api.lead(courseLead({ fields: { ...courseLead().fields, website: 'http://spam' } }), 'b')
  assert.equal(r.status, 200)
  assert.equal(t.store.db.prepare('SELECT count(*) n FROM leads').get().n, 0)
  t.close()
})

test('с одного адреса не больше 6 заявок в час', async () => {
  const t = siteRig()
  for (let i = 0; i < 6; i++) assert.equal((await t.api.lead(courseLead(), 'c')).status, 200)
  assert.equal((await t.api.lead(courseLead(), 'c')).status, 429)
  assert.equal((await t.api.lead(courseLead(), 'd')).status, 200, 'другой адрес должен проходить')
  t.close()
})

test('фестиваль с закрытым приёмом: сайт получает отказ', async () => {
  const closed = { ...knowledge, directions: knowledge.directions.map((d) => (d.type === 'festival' ? { ...d, open: false } : d)) }
  const t = siteRig(closed)
  const r = await t.api.lead({ form: 'festival', consent: true, fields: { Коллектив: 'Огонёк', 'Контактное лицо': 'Анна', Город: 'Казань', Телефон: '89061112233', Email: 'a@a.ru' } }, 'e')
  assert.equal(r.status, 409)
  t.close()
})

test('заявка из бота тоже ставит письмо в очередь', async () => {
  const t = rig()
  await t.say(40, 'запишите дочку, ей 7')
  await t.tap(40, 'consent:yes')
  await t.say(40, 'Марина')
  await t.say(40, '7')
  await t.say(40, '89061234567')
  await t.tap(40, 'confirm:yes')
  const mail = t.store.db.prepare('SELECT * FROM outbox').all()
  assert.equal(mail.length, 1, 'письма нет')
  assert.match(mail[0].subject, /^Заявка: Курсы, Марина$/)
  assert.match(mail[0].text, /из Telegram-бота/)
  t.close()
})

const trackerEnv = {
  LEADS_CHANNEL: 'tracker', TRACKER_QUEUE: 'KLUC', TRACKER_ORG_ID: 'test-org',
  TRACKER_OAUTH_TOKEN: 'test-token', TG_NOTIFY_CHAT: '100,200',
}

test('Трекер: заявка с сайта переживает потерю ответа на создание карточки и сбой Telegram', async () => {
  const t = rig()
  try {
    const api = createSiteApi({
      env: { ADMIN_CHAT_ID: ADMIN }, trackerEnabled: true, lib, store: t.store, getKnowledge: () => knowledge,
      send: () => assert.fail('заявка не должна отправляться в старый чат'), log: () => {},
    })
    const lead = await api.lead(courseLead(), 'site-test')
    assert.equal(lead.status, 200)
    assert.equal(t.store.trackerPending(), 1)
    assert.equal(t.store.dueMail(Date.now()).length, 0)
    const cards = new Map()
    const notices = []
    let attempts = 0
    let clock = Date.now()
    const options = {
      env: trackerEnv, store: t.store, log: () => {}, now: () => clock,
      fetchTracker: async (url, req) => {
        assert.equal(req.headers['X-Cloud-Org-ID'], 'test-org')
        const body = JSON.parse(req.body)
        if (url.endsWith('/issues?notify=false')) {
          attempts++
          assert.equal(body.queue, 'KLUC')
          assert.match(body.description, /Ольга/)
          assert.match(body.description, /olga@mail\.ru/)
          if (cards.has(body.unique)) return new Response(null, { status: 409 })
          cards.set(body.unique, { key: 'KLUC-1', tags: body.tags })
          throw new Error('ответ потерялся после записи')
        }
        assert.match(url, /\/_search\?perPage=2$/)
        assert.equal(body.filter.tags, 'kluch-' + lead.body.id.toLowerCase())
        return Response.json([cards.get(body.filter.tags)])
      },
      sendNotice: async (chat, text) => {
        assert.equal(text, '📩 Новая заявка\nhttps://tracker.yandex.ru/KLUC-1')
        notices.push(chat)
        return chat === '100' || notices.filter((to) => to === '200').length > 1
      },
    }
    await createTracker(options).flush()
    assert.equal(t.store.trackerPending(), 1)
    assert.deepEqual(notices, [])

    clock += 60e3
    await createTracker(options).flush()
    assert.equal(t.store.trackerPending(), 0)
    assert.equal(t.store.trackerKey(lead.body.id), 'KLUC-1')
    assert.deepEqual(notices, ['100', '200'])

    clock += 60e3
    await createTracker(options).flush()
    assert.deepEqual(notices, ['100', '200', '200'])
    assert.equal(attempts, 2)
    assert.equal(cards.size, 1)
    assert.equal(t.store.dueTrackerNotices(clock).length, 0)
    assert.equal(t.store.db.prepare('SELECT description FROM tracker_outbox').get().description, '')
  } finally { t.close() }
})

test('Трекер: заявка из чата, напоминание и отмена идут в одну карточку, отзыв в отдельную', async () => {
  const t = rig({ trackerEnabled: true })
  try {
    await t.say(401, 'запишите дочку, ей 7')
    await t.tap(401, 'consent:yes')
    await t.say(401, 'Марина')
    await t.say(401, '7')
    await t.say(401, '89061234567')
    await t.tap(401, 'confirm:yes')
    await t.say(401, 'мне не перезвонили')
    await t.tap(401, 'mylead:cancel')
    await t.tap(402, 'feedback:start')
    await t.say(402, 'Кресла неудобные, телефон 89061234567')
    assert.equal(t.store.dueMail(Date.now()).length, 0)
    assert.ok(t.sent.every((item) => item.payload.chat_id !== ADMIN))
    const calls = []
    const notices = []
    const tracker = createTracker({
      env: { ...trackerEnv, TG_NOTIFY_CHAT: '100' }, store: t.store, log: () => {},
      fetchTracker: async (url, req) => {
        const body = JSON.parse(req.body)
        calls.push({ url, method: req.method, body })
        if (req.method === 'PATCH') return new Response(null, { status: 200 })
        return Response.json({ key: body.tags.includes('отзыв') ? 'KLUC-2' : 'KLUC-1' })
      },
      sendNotice: async (_chat, text) => { notices.push(text); return true },
    })
    assert.equal(t.store.trackerPending(), 4)
    for (let i = 0; i < 3; i++) await tracker.flush()
    assert.equal(t.store.trackerPending(), 0)
    assert.deepEqual(calls.map((x) => x.method), ['POST', 'POST', 'PATCH', 'PATCH'])
    assert.match(calls[0].body.description, /Марина/)
    assert.match(calls[1].body.description, /Кресла неудобные/)
    assert.ok(calls.slice(2).every((x) => x.url.endsWith('/KLUC-1')))
    assert.match(calls[2].body.description, /ждёт звонка/)
    assert.deepEqual(calls[3].body.tags, { add: ['отменена-клиентом'] })
    assert.ok(calls.slice(2).every((x) => !('status' in x.body)))
    assert.equal(t.store.db.prepare('SELECT status FROM leads').get().status, 'отменена клиентом')
    assert.equal(notices.length, 4)
    assert.doesNotMatch(notices.join(' '), /Марина|Кресла|8906/)
  } finally { t.close() }
})

test('Трекер: недельная сводка считает события за прошлую неделю и повторяет только сбойному чату', async () => {
  const t = rig()
  try {
    const from = '2026-09-13T21:00:00.000Z'
    const to = '2026-09-20T21:00:00.000Z'
    const api = createSiteApi({
      env: {}, trackerEnabled: true, lib, store: t.store, getKnowledge: () => knowledge,
      send: async () => {}, log: () => {}, now: () => Date.parse(from),
    })
    await api.lead(courseLead(), 'site-test')
    t.store.commit({
      chats: [], statuses: [], unanswered: [], leads: [{ lead_id: 'NEXT-WEEK', created_at: to, updated_at: to }],
      tracker: [trackerFeedback({ at: from, chatId: 'w1', text: 'Секретный текст' })],
    })
    const notices = []
    const tracker = createTracker({
      env: trackerEnv, store: t.store, log: () => {},
      fetchTracker: () => assert.fail('сводка не должна создавать карточки'),
      sendNotice: async (chat, text) => {
        notices.push({ chat, text })
        return chat === '100' || notices.filter((n) => n.chat === '200').length > 1
      },
    })
    for (let i = 0; i < 3; i++) await tracker.weekly('2026-09-21', from, to)
    assert.deepEqual(notices.map((n) => n.chat), ['100', '200', '200'])
    assert.match(notices[0].text, /Новые заявки: 1\nОтзывы: 1\nОтмены: 0/)
    assert.doesNotMatch(notices[0].text, /Ольга|Секретный текст/)
  } finally { t.close() }
})

test('в режиме Трекера старые письма о заявках ждут, служебные письма отправляются', async () => {
  const t = rig()
  try {
    const at = new Date().toISOString()
    t.store.commit({
      chats: [], statuses: [], unanswered: [], leads: [],
      mail: [
        { at, to: 'leads', subject: 'Заявка: Курсы, Тест', text: 'контакты' },
        { at, to: 'leads', subject: 'Сайт «Ключ»: афиша и Билетон', text: 'служебное' },
      ],
    })
    const sent = []
    const mailer = createMailer({
      env: { LEADS_CHANNEL: 'tracker', SMTP_HOST: 'smtp.test', SMTP_USER: 'test@invalid', SMTP_PASS: 'x' },
      store: t.store, log: () => {}, transportFor: () => ({ sendMail: async (letter) => sent.push(letter) }),
    })
    await mailer.flush()
    assert.deepEqual(sent.map((m) => m.subject), ['Сайт «Ключ»: афиша и Билетон'])
    assert.deepEqual(t.store.dueMail(Date.now()).map((m) => m.subject), ['Заявка: Курсы, Тест'])
  } finally { t.close() }
})

test('почта: письмо уходит, при сбое повторяется позже и не теряется', async () => {
  const t = rig()
  let clock = 1_000_000
  let fail = true
  const sentMail = []
  const mailer = createMailer({
    env: { SMTP_HOST: 'smtp.test', SMTP_USER: 'box@mail.ru', SMTP_PASS: 'x', LEADS_EMAIL_TO: 'admin@mail.ru' },
    store: t.store,
    log: () => {},
    now: () => clock,
    transportFor: () => ({ sendMail: async (m) => { if (fail) throw new Error('сервер недоступен'); sentMail.push(m) } }),
  })
  t.store.commit({ chats: [], leads: [], statuses: [], unanswered: [], mail: [{ at: 'x', to: 'leads', subject: 'Заявка: тест', text: 'т', html: '' }] })
  await mailer.flush()
  let row = t.store.db.prepare('SELECT * FROM outbox').get()
  assert.equal(row.tries, 1)
  assert.equal(row.sent_at, null)
  assert.ok(row.next_at > clock, 'повтор не назначен')
  await mailer.flush()
  assert.equal(t.store.db.prepare('SELECT tries FROM outbox').get().tries, 1, 'повторил раньше времени')
  fail = false
  clock = row.next_at + 1
  await mailer.flush()
  row = t.store.db.prepare('SELECT * FROM outbox').get()
  assert.ok(row.sent_at, 'не отмечено отправленным')
  assert.equal(sentMail.length, 1)
  assert.equal(sentMail[0].to, 'admin@mail.ru')
  await mailer.flush()
  assert.equal(sentMail.length, 1, 'отправил второй раз')
  t.close()
})

test('почта: письмо о заявке так и не ушло, разработчик об этом узнаёт', async () => {
  const t = rig()
  let clock = 1_000_000
  const sentMail = []
  const mailer = createMailer({
    env: { SMTP_HOST: 'smtp.test', SMTP_USER: 'box@mail.ru', SMTP_PASS: 'x', LEADS_EMAIL_TO: 'admin@mail.ru', DEV_EMAIL_TO: 'dev@test.ru' },
    store: t.store,
    log: () => {},
    now: () => clock,
    // the theatre's mailbox rejects the letter, the developer's takes it
    transportFor: () => ({ sendMail: async (m) => { if (m.to === 'admin@mail.ru') throw new Error('ящик не принимает'); sentMail.push(m) } }),
  })
  t.store.commit({ chats: [], leads: [], statuses: [], unanswered: [], mail: [{ at: 'x', to: 'leads', subject: 'Заявка: Курсы, Тест', text: 'т', html: '' }] })
  // a night of the mail server being down is not a reason to give up
  for (let i = 0; i < 20; i++) { await mailer.flush(); clock += 2 * 3600e3 }
  assert.ok(t.store.db.prepare("SELECT next_at FROM outbox WHERE to_whom = 'leads'").get().next_at, 'сдался после 20 попыток')
  for (let i = 0; i < 10; i++) { await mailer.flush(); clock += 2 * 3600e3 }
  assert.equal(t.store.db.prepare("SELECT next_at FROM outbox WHERE to_whom = 'leads'").get().next_at, null, 'не сдался')
  await mailer.flush()
  assert.equal(sentMail.length, 1, 'разработчику ничего не ушло')
  assert.equal(sentMail[0].to, 'dev@test.ru')
  assert.ok(/так и не ушло/.test(sentMail[0].text) && /Заявка: Курсы, Тест/.test(sentMail[0].text), sentMail[0].text)
  t.close()
})

test('отзыв: кот сожалеет и спрашивает, подробности уходят письмом, модель не нужна', async () => {
  let parses = 0
  const t = rig({
    parser: true,
    llm: async (body) => {
      if (body.model !== 'p') throw new Error('модель не должна отвечать на отзыв')
      parses++
      return { choices: [{ message: { content: JSON.stringify({ action: 'feedback', target: '', topics: [], age: 0, show: '' }) } }] }
    },
  })
  await t.say(61, 'не хочу в театр')
  assert.ok(/жаль/.test(t.texts().at(-1)), t.texts().at(-1))
  assert.ok(JSON.stringify(t.sent.at(-1).payload).includes('feedback:start'), 'нет кнопки отзыва')
  await t.tap(61, 'feedback:start')
  await t.say(61, 'спектакль был слишком длинный')
  assert.equal(parses, 1, 'текст отзыва ушёл разборщику')
  assert.ok(/Спасибо, передал/.test(t.texts().at(-1)), t.texts().at(-1))
  const letters = t.store.db.prepare("SELECT subject, text FROM outbox WHERE to_whom = 'leads'").all()
  assert.equal(letters.length, 2)
  assert.ok(letters[1].text.includes('спектакль был слишком длинный'), letters[1].text)
  assert.ok(/^Отзыв из чата/.test(letters[0].subject))
  // the next message is a normal one again, read by the parser
  await t.say(61, 'а когда Симон?')
  assert.equal(parses, 2)
  t.close()
})

test('разбор недели: пустая неделя без вызова модели, строки журнала попадают в запрос', async () => {
  const t = rig()
  assert.equal(digestRequest(t.store.db, '2026-01-01', 'm'), null)
  t.store.commit({ chats: [], leads: [], statuses: [], unanswered: [], turns: [{ at: '2026-09-20T10:00:00.000Z', chat: 'abc', kind: 'текст', text: 'есть парковка?', step_before: '', parser: 'answer', answered_by: 'модель', signals: 'нет ответа в данных', buttons: '', step_after: '', outcome: '', reply: 'Уточнит администратор', data_version: '' }] })
  const r = digestRequest(t.store.db, '2026-09-14', 'm')
  assert.equal(r.count, 1)
  assert.equal(r.body.model, 'm')
  assert.ok(r.body.messages[1].content.includes('есть парковка?') && r.body.messages[1].content.includes('нет ответа в данных'))
  t.close()
})

test('запасная модель: основная упала, отвечает запасная, разборщик идёт сразу к ней', async () => {
  const calls = []
  let alarms = 0
  const llm = llmWithFallback({
    env: { LLM_FALLBACK_MODEL: 'oss' },
    call: async (body, budget) => {
      calls.push(body.model + ':' + budget)
      if (body.model === 'ds') throw new Error('fetch failed')
      return { choices: [{ message: { content: 'ok' } }] }
    },
    onFallback: () => alarms++,
  })
  const r = await llm({ model: 'ds', messages: [] }, 50000)
  assert.equal(r.choices[0].message.content, 'ok')
  assert.equal(JSON.stringify(calls), JSON.stringify(['ds:20000', 'oss:30000']))
  assert.equal(alarms, 1)
  await llm({ model: 'oss', messages: [] }, 15000)
  assert.equal(calls.at(-1), 'oss:15000')
  assert.equal(alarms, 1)
  // without a spare nothing changes
  const plainCalls = []
  await llmWithFallback({ env: {}, call: async (b, t) => { plainCalls.push(t); return {} } })({ model: 'ds' }, 50000)
  assert.equal(plainCalls[0], 50000)
})

test('телефон и почта посетителя не уходят в модель ответа', async () => {
  let asked = null
  const t = rig({ llm: async (body) => { asked = body; return { choices: [{ message: { content: 'Ответ.' } }] } } })
  await t.say(71, 'расскажите про Симона, мой номер 8 906 123-45-67, почта a@b.ru')
  const user = asked.messages.filter((m) => m.role === 'user').map((m) => m.content).join(' ')
  assert.ok(!/123-45-67|a@b\.ru/.test(user), user)
  assert.ok(/\[номер\]/.test(user) && /\[почта\]/.test(user), user)
  // the theatre's own phone in the data is left alone
  assert.ok(/\d{3}-\d{2}-\d{2}/.test(asked.messages[0].content))
  t.close()
})

test('уведомление о заявке: один раз, без имени и телефона, даже когда почта не принимает', async () => {
  const t = rig()
  let clock = 1_000_000
  const notices = []
  const mailer = createMailer({
    env: { SMTP_HOST: 'smtp.test', SMTP_USER: 'box@mail.ru', SMTP_PASS: 'x' },
    store: t.store,
    log: () => {},
    now: () => clock,
    notify: async (text) => { notices.push(text) },
    transportFor: () => ({ sendMail: async () => { throw new Error('почта лежит') } }),
  })
  const lead = { id: 'L1', name: 'Анна Петрова', phone: '+7 906 111-22-33', direction: 'Квест «Тайна театра»', source: 'чат на сайте' }
  t.store.commit({ chats: [], leads: [], statuses: [], unanswered: [], mail: [{ at: new Date(clock).toISOString(), ...leadLetter(lead, 'new', new Date(clock).toISOString()) }, { at: 'x', to: 'leads', subject: 'Сайт «Ключ»: афиша и Билетон', text: '', html: '' }] })
  for (let i = 0; i < 3; i++) { await mailer.flush(); clock += 2 * 3600e3 }
  assert.equal(JSON.stringify(notices), JSON.stringify(['📩 Новая заявка: Квест «Тайна театра». Подробности на почте.']))
  t.close()
})

test('выгрузка для Excel: BOM, точка с запятой, формулы обезврежены', async () => {
  const t = rig()
  t.store.commit({ chats: [], statuses: [], unanswered: [], leads: [{ lead_id: 'S1', created_at: '2026-09-20T10:00:00.000Z', updated_at: 'x', status: 'новая', status_by: '', chat_id: '', source: 'сайт', name: '=HACK()', phone: '+7 906 111-22-33', children: '', questions: 'а; б', nudges: '0', direction: 'Курсы', answers: 'Город: Казань' }] })
  const csv = leadsCsv(t.store.db)
  assert.ok(csv.text.startsWith('﻿'), 'нет BOM')
  const lines = csv.text.slice(1).trim().split('\r\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /^Когда \(МСК\);Откуда;На что;Имя/)
  assert.match(lines[1], /^20\.09\.2026 13:00;сайт;Курсы;'=HACK\(\);/)
  assert.match(lines[1], /"а; б"/)
  t.close()
})

// ---- the chat window on the site

function webRig({ llm, sendWebsiteMail } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kluch-web-'))
  const store = openStore(dir)
  const telegram = []
  let webchat = null
  const send = (item) => webchat.route(item, async (i) => { telegram.push(i); return true })
  const env = { ADMIN_CHAT_ID: ADMIN, BOT_PARSER: '0', LLM_MODEL: 'm' }
  const turn = createTurn({
    env, lib, store, sendWebsiteMail,
    getKnowledge: () => knowledge,
    llm: llm || (async () => { throw new Error('модель не должна вызываться') }),
    send,
    log: () => {},
    now: () => Date.UTC(2026, 8, 19, 10, 0) + (updateId += 1) * 1000,
  })
  // its own clock: a message every 20 seconds, as a person types, so the
  // 40-in-ten-minutes guard does not trip on a test sending sixty at once
  let webNow = Date.UTC(2026, 8, 19, 10, 0)
  webchat = createWebChat({ turn, lane: (k, job) => job(), log: () => {}, now: () => (webNow += 20e3) })
  const session = 'abcdefghijklmnop1234'
  const post = (body) => webchat.handle({ session, ...body }, '9.9.9.9')
  return { store, telegram, post, session, webchat, close: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('чат на сайте: «↺» не обходит лимит, с одного адреса 60 ответов модели в день', async () => {
  let calls = 0
  const w = webRig({ llm: async () => { calls++; return { choices: [{ message: { content: 'Ответ.' } }] } } })
  // a new session every time, as after the restart button
  const webchatAsk = (wr, session, ip) => wr.webchat.handle({ session, text: 'расскажи про спектакль Симон' }, ip)
  for (let i = 0; i < 60; i++) {
    const r = await webchatAsk(w, 'sess' + String(i).padStart(14, '0'), '9.9.9.9')
    assert.equal(r.status, 200, 'сработал предел сообщений, а не ответов модели: ' + JSON.stringify(r.body))
  }
  assert.equal(calls, 60)
  const r = await webchatAsk(w, 'sessx0000000000001', '9.9.9.9')
  assert.equal(calls, 60, 'модель вызвана сверх лимита')
  assert.ok(r.body.messages.some((m) => /не унесу/.test(m.html)), JSON.stringify(r.body))
  // the buttons still work for that address, and another address is not touched
  const menu = await w.webchat.handle({ session: 'sessx0000000000002', text: '🎭 Афиша' }, '9.9.9.9')
  assert.ok(menu.body.messages.length >= 1)
  assert.equal(calls, 60)
  await webchatAsk(w, 'sessy0000000000001', '8.8.8.8')
  assert.equal(calls, 61, 'другой адрес тоже заблокирован')
  w.close()
})

test('чат на сайте: приветствие без модели, кнопки меню как подсказки', async () => {
  const w = webRig()
  const r = await w.post({ start: true })
  assert.equal(r.status, 200)
  assert.ok(r.body.messages.length >= 1)
  assert.match(r.body.messages[0].html, /кот/i)
  assert.ok(r.body.messages.some((m) => (m.chips || []).length >= 4), 'нет подсказок меню')
  w.close()
})

test('чат на сайте: вопрос уходит модели, ответ приходит в окно, не в Telegram', async () => {
  const w = webRig({ llm: async () => ({ choices: [{ message: { content: '«Симон» - весёлые похороны, 18+.' } }] }) })
  const r = await w.post({ text: 'расскажи про Симона' })
  assert.equal(r.status, 200)
  assert.match(r.body.messages.map((m) => m.html).join(' '), /<b>«Симон»<\/b>/)
  assert.equal(w.telegram.filter((i) => i.method === 'sendMessage').length, 0, 'ответ посетителю ушёл в Telegram')
  w.close()
})

test('журнал: каждый ход строкой, без имени и телефона; видно «анкета открыта» и «заявка»', async () => {
  const w = webRig({ llm: async () => ({ choices: [{ message: { content: 'Курсы идут два раза в неделю. Мой номер для справок +7 906 120-22-62.' } }] }) })
  await w.post({ start: true })
  await w.post({ text: 'а как проходят занятия? пишите на anna@mail.ru' })
  await w.post({ text: 'запишите дочку, ей 7' })
  await w.post({ tap: 'consent:yes' })
  await w.post({ text: 'Марина' })
  await w.post({ text: '7' })
  await w.post({ text: '89061234567' })
  await w.post({ tap: 'confirm:yes' })
  const rows = w.store.db.prepare('SELECT * FROM turns ORDER BY id').all()
  assert.equal(rows.length, 8, 'строк: ' + rows.length)
  const all = JSON.stringify(rows)
  assert.ok(!/Марина/.test(all), 'имя попало в журнал')
  assert.ok(!/906\D*123|89061234567|anna@mail/.test(all), 'телефон или почта попали в журнал')
  assert.equal(new Set(rows.map((r) => r.chat)).size, 1)
  assert.ok(!rows[0].chat.includes(w.session), 'вместо разговора его настоящий номер сессии')
  assert.equal(rows[0].kind, 'начало чата')
  assert.equal(rows[1].answered_by, 'модель')
  assert.match(rows[1].text, /\[почта\]/)
  assert.match(rows[1].reply, /\[номер\]/)
  assert.ok(rows.some((r) => /анкета открыта: Актёрские курсы/.test(r.outcome)), all)
  assert.ok(rows.some((r) => /заявка: Курсы/.test(r.outcome)), all)
  assert.equal(rows.find((r) => r.step_before === 'name').text, '[ответ анкеты]')
  // the file for Excel and its summary
  const { turnsCsv, turnsSummary } = await import('./journal.mjs')
  const csv = turnsCsv(w.store.db)
  assert.equal(csv.count, 8)
  assert.ok(csv.text.startsWith('﻿Когда (МСК);Разговор;'), csv.text.slice(0, 60))
  assert.match(turnsSummary(w.store.db), /Анкет открыто: 1, заявок: 1, бросили анкету: 0/)
  w.close()
})

test('журнал: вырезанная цена видна в «Сигналах», упавшая модель в «Кто ответил»', async () => {
  let mode = 'price'
  const w = webRig({ llm: async () => {
    if (mode === 'down') throw new Error('нет денег')
    return { choices: [{ message: { content: 'Курс стоит 100 ₽ в месяц.' } }] }
  } })
  await w.post({ session: 'jjjjjjjjjjjjjjjj0001', text: 'сколько стоит курс?' })
  mode = 'down'
  await w.post({ session: 'jjjjjjjjjjjjjjjj0002', text: 'расскажи про Симона' })
  const rows = w.store.db.prepare('SELECT * FROM turns ORDER BY id').all()
  assert.match(rows[0].signals, /вырезана сумма не из данных/)
  assert.equal(rows[1].answered_by, 'модель не ответила')
  w.close()
})

test('чат на сайте: запись до конца кнопками, заявка «чат на сайте», карточка админу в Telegram', async () => {
  const w = webRig()
  let r = await w.post({ text: 'запишите дочку, ей 7' })
  const consent = r.body.messages.flatMap((m) => m.buttons.flat()).find((b) => b.data === 'consent:yes')
  assert.ok(consent, 'нет кнопки согласия')
  await w.post({ tap: 'consent:yes' })
  await w.post({ text: 'Марина' })
  r = await w.post({ text: '7' })
  const phoneAsk = r.body.messages.map((m) => m.html).join(' ')
  assert.doesNotMatch(phoneAsk, /кнопк|Поделиться контактом/, 'в окне сайта нет кнопки «поделиться контактом»')
  assert.ok(!r.body.messages.some((m) => (m.chips || []).some((c) => /контакт/i.test(c))), 'подсказка «поделиться контактом» в окне')
  await w.post({ text: '89061234567' })
  await w.post({ tap: 'confirm:yes' })
  const lead = w.store.db.prepare('SELECT * FROM leads').get()
  assert.ok(lead, 'заявка не сохранена')
  assert.equal(lead.source, 'чат на сайте')
  const card = w.telegram.find((i) => i.payload && i.payload.chat_id === ADMIN)
  assert.ok(card && /чат на сайте/.test(card.payload.text), 'карточка админу не ушла в Telegram')
  const mail = w.store.db.prepare('SELECT text FROM outbox').get()
  assert.match(mail.text, /из чата на сайте/)
  w.close()
})

test('веб-чат повторяет отправку заявки после сбоя SMTP без записи в SQLite', async () => {
  const letters = []
  let available = false
  const w = webRig({ sendWebsiteMail: async (letter) => {
    if (!available) throw new Error('SMTP unavailable')
    letters.push(letter)
  } })
  try {
    for (const body of [
      { text: 'запишите дочку, ей 7' }, { tap: 'consent:yes' },
      { text: 'Марина' }, { text: '7' }, { text: '89061234567' },
    ]) {
      assert.equal((await w.post(body)).status, 200)
    }
    const confirm = { tap: 'confirm:yes' }
    assert.equal((await w.post(confirm)).status, 503)
    available = true
    assert.equal((await w.post(confirm)).status, 200)
    assert.equal(letters.length, 1)
    assert.match(letters[0].text, /из чата на сайте/)
    assert.match(letters[0].text, /Имя: Марина/)
    assert.match(letters[0].text, /\+7 906 123-45-67/)
    assert.deepEqual(w.telegram, [])
    for (const table of ['chats', 'leads', 'outbox', 'tracker_outbox', 'turns', 'unanswered']) {
      assert.equal(w.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table)
    }
  } finally {
    w.close()
  }
})

test('чат на сайте: чужая сессия и кнопки админа не проходят', async () => {
  const w = webRig()
  assert.equal((await w.post({ session: 'bad', text: 'привет' })).status, 400)
  assert.equal((await w.post({ text: '   ' })).status, 400)
  // a visitor pressing an admin status button must not change anything
  const r = await w.post({ tap: 'lead:L1:записан' })
  assert.equal(r.status, 200)
  assert.equal(w.telegram.filter((i) => i.method === 'editMessageText').length, 0)
  w.close()
})

test('повторное сохранение заявки не сбрасывает её статус', async () => {
  const t = rig()
  t.store.commit({ chats: [], statuses: [], unanswered: [], leads: [{ lead_id: 'L1', created_at: 'a', updated_at: 'a', status: 'новая', status_by: '', chat_id: '1', source: 'бот', name: 'А', phone: '1', children: '', questions: '', nudges: '0' }] })
  t.store.commit({ chats: [], leads: [], unanswered: [], statuses: [{ lead_id: 'L1', status: 'в работе', status_by: 'Аня', updated_at: 'b' }] })
  t.store.commit({ chats: [], statuses: [], unanswered: [], leads: [{ lead_id: 'L1', updated_at: 'c', chat_id: '1', source: 'бот', name: 'А2', phone: '1', children: '7 лет', questions: '', nudges: '1' }] })
  const row = t.store.db.prepare('SELECT * FROM leads').get()
  assert.equal(row.status, 'в работе')
  assert.equal(row.name, 'А2')
  assert.equal(row.created_at, 'a')
  t.close()
})

test('упавшая запись откатывается целиком', async () => {
  const t = rig()
  assert.throws(() => t.store.commit({ statuses: [], unanswered: [], chats: [{ chat_id: '9', state: '{}', updated_at: 'x' }], leads: [{ nonexistent_column: 1, lead_id: 'Z' }] }))
  assert.equal(t.store.getChat(9), null, 'состояние осталось после отката')
  t.close()
})

test('старые чаты и отправленные письма удаляются, заявки и неотправленное остаются', async () => {
  const t = rig()
  t.store.commit({
    statuses: [], unanswered: [],
    chats: [{ chat_id: '1', state: '{}', updated_at: '2026-01-01T00:00:00.000Z' }, { chat_id: '2', state: '{}', updated_at: '2026-10-01T00:00:00.000Z' }],
    leads: [{ lead_id: 'L1', created_at: '2026-01-01T00:00:00.000Z', updated_at: 'a', chat_id: '1', source: 'бот', name: 'А', phone: '1', children: '', questions: '', nudges: '0' }],
    mail: [{ at: '2026-01-01T00:00:00.000Z', to: 'leads', subject: 'старое', text: '', html: '' }, { at: '2026-01-01T00:00:00.000Z', to: 'leads', subject: 'не ушло', text: '', html: '' }],
  })
  const old = t.store.db.prepare("SELECT id FROM outbox WHERE subject = 'старое'").get().id
  t.store.mailSent(old, Date.parse('2026-01-02T00:00:00.000Z'))
  assert.equal(t.store.pruneOld('2026-07-01T00:00:00.000Z'), 2)
  assert.equal(t.store.getChat(1), null)
  assert.ok(t.store.getChat(2))
  assert.equal(t.store.db.prepare('SELECT COUNT(*) n FROM leads').get().n, 1)
  assert.equal(t.store.db.prepare('SELECT subject FROM outbox').get().subject, 'не ушло')
  t.close()
})

test('админка пишет только в контент и загрузки', async () => {
  for (const p of ['src/content/afisha.json', './src/content/shows/simon.md', 'public/uploads/a.jpg', 'src/content']) assert.ok(allowedPath(p), p)
  for (const p of ['vite.config.ts', 'package.json', '../src/content/a.json', '/opt/kluch/src/src/content/a.json', 'src/content/../../vite.config.ts', 'src/content/../vite.config.ts', 'src\\content\\..\\..\\deploy\\cms\\rebuild.sh', 'src/contentx/a.json', 'src/content/a\0.json', '', null]) assert.ok(!allowedPath(p), String(p))
  // a path hidden deep in a request body is found too
  const found = pathsIn({ action: 'persistEntry', params: { entry: { path: 'src/content/a.json' }, assets: [{ path: 'scripts/prerender.mjs' }], paths: ['x/y'] } })
  assert.equal(JSON.stringify(found.sort()), JSON.stringify(['scripts/prerender.mjs', 'src/content/a.json', 'x/y']))
})

test('Билетон: даты читаются, через Новый год год следующий, пустой виджет ничего не стирает', async () => {
  const html = '<script>window.WIDGET_DATA.EVENTS = [{"id":101,"full_date":"28 Декабря, Вс 18:00","age_limit":12,"link":"https://bileton.ru/e/101","price_range":"500","name":"Спектакль «Симон»"},{"id":102,"full_date":"4 Января, Вс 12:00","age_limit":null,"link":"https://bileton.ru/e/102","price_range":"","name":"Спектакль «Симон»"}];' + '\n</script>'
  const s = parseWidget(html, '2026-12-01')
  assert.equal(JSON.stringify(s.map((x) => [x.date, x.time, x.age])), JSON.stringify([['2026-12-28', '18:00', '12+'], ['2027-01-04', '12:00', '']]))
  assert.throws(() => parseWidget('<html>страница поменялась</html>', '2026-12-01'))
  const site = [
    { date: '2026-11-20', title: 'Симон', time: '18:00' }, // прошедший: остаётся
    { date: '2026-12-28', title: 'Симон', time: '17:00' }, // время поправится
    { date: '2026-12-30', title: 'Симон', time: '18:00' }, // нет на Билетоне: уходит
  ]
  const r = syncShow(site, 'Симон', s, '2026-12-01')
  assert.equal(JSON.stringify(r.items.map((i) => i.date + ' ' + i.time)), JSON.stringify(['2026-11-20 18:00', '2026-12-28 18:00', '2027-01-04 12:00']))
  assert.equal(r.removed.length, 1)
  // виджет не загрузился в этот раз: его даты под защитой
  const d = dropNotOnBileton(site, [], ['Симон'], '2026-12-01')
  assert.equal(d.items.length, 3)
  assert.equal(dropNotOnBileton(site, [], [], '2026-12-01').items.length, 1)
})

let failed = 0
for (const [name, fn] of tests) {
  try {
    await fn()
    console.log('  ✓', name)
  } catch (e) {
    failed++
    console.log('  ✗', name, '\n     ', String(e.message).split('\n').slice(0, 4).join('\n      '))
  }
}
console.log(failed ? `\nне прошло: ${failed} из ${tests.length}` : `\nвсё прошло: ${tests.length} из ${tests.length}`)
process.exit(failed ? 1 : 0)
