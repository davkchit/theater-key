# Как устроены сайт и бот на сервере

Один VPS (Beget, Ubuntu), без Docker. Caddy держит домен и HTTPS, отдаёт сайт
из `/opt/kluch/site` и пересылает `/api/*` боту на `127.0.0.1:8787`.

| Папка | Что там |
|---|---|
| `/opt/kluch/src` | git-репозиторий сайта, сюда коммитит админка (`deploy/cms/README.md`) |
| `/opt/kluch/site` | ссылка на текущую собранную копию сайта (`site-<время>`) |
| `/opt/kluch/app` | копия кода, из которой работает бот |
| `/opt/kluch/data` | база бота `kluch.sqlite` и `bot.log` |
| `/etc/kluch.env` | настройки и ключи бота (образец: `bot/env.example`) |

Бот — служба `kluch-bot`: пользователь `kluch`, `WorkingDirectory=/opt/kluch/app`,
`EnvironmentFile=/etc/kluch.env`, `ExecStart=/usr/bin/node --no-warnings bot/server/index.mjs`,
`MemoryMax=200M`, писать может только в `/opt/kluch/data`.

## Выложить новую версию

Сайт: `git push server master`, дальше сам (пересборка и `kluch-site-publish`).

Бот (с копией на случай отката):

```sh
cd /opt/kluch && TS=$(date +%s)
cp -a app/bot app/bot.bak-$TS
rm -rf app/bot && cp -a src/bot app/bot && chown -R root:root app/bot
systemctl restart kluch-bot
curl -s http://127.0.0.1:8787/health
```

Откат: `rm -rf app/bot && mv app/bot.bak-<время> app/bot && systemctl restart kluch-bot`.

## Заявки и отзывы на сайте

Веб-формы и веб-чат отправляют сообщения напрямую на `LEADS_EMAIL_TO` (по умолчанию `SMTP_USER`). Для их работы нужен настроенный SMTP. При ошибке доставки API возвращает HTTP 503, и посетитель может повторить отправку. Отправки через сайт отсутствуют в SQLite и в выгрузке заявок. Ранее сохранённые данные остаются доступны через выгрузку.

## Заявки и отзывы Telegram-бота в Яндекс Трекере

Создайте закрытую очередь и дайте аккаунту интеграции права на просмотр, создание и редактирование карточек в ней. Получите [OAuth-токен Трекера](https://yandex.ru/support/tracker/ru/api/access). В `/etc/kluch.env` задайте `LEADS_CHANNEL=tracker`, `TRACKER_QUEUE` (ключ очереди), `TRACKER_ORG_ID`, `TRACKER_ORG_TYPE=cloud` (`360` для организации Яндекс 360), `TRACKER_OAUTH_TOKEN`, `TG_NOTIFY_TOKEN` и `TG_NOTIFY_CHAT`.

Заявки и отзывы из Telegram поступают в Трекер из очереди SQLite. Дополнения, напоминания и отмены обновляют описание заявки в той же карточке. Отмена добавляет метку `отменена-клиентом`. Статусы и рабочие комментарии администратор ведёт в Трекере. Уведомления в Telegram содержат ссылку на карточку, недельная сводка по понедельникам после 9:00 МСК содержит только числа и ссылку на очередь.

В этом режиме очередь почтовых уведомлений и недельная выгрузка по почте отключены. Старые неотправленные письма о заявках остаются в SQLite. Прежние заявки массово в Трекер не переносятся.

При переключении обновите описание обработки заявок на странице `/politika`. Сейчас там указан почтовый маршрут.

После переключения проверьте `/health` (`tracker: true`), создайте одну синтетическую заявку через Telegram-бота и убедитесь, что появилась карточка и пришла ссылка в Telegram. `trackerPending` показывает число событий, ожидающих записи в Трекер. Ошибки доставки видны в журнале бота, события повторяются из SQLite. По умолчанию `LEADS_CHANNEL=mail`.

## Полезное

| Что | Команда |
|---|---|
| Логи бота | `journalctl -u kluch-bot -n 100` или `/opt/kluch/data/bot.log` |
| Жив ли бот, свежее ли знание, включена ли почта | `curl -s http://127.0.0.1:8787/health` |
| Заявки для Excel | `cd /opt/kluch/app && BOT_DATA_DIR=/opt/kluch/data node bot/server/export-leads.mjs` |
| Журнал разговоров с котом | `cd /opt/kluch/app && BOT_DATA_DIR=/opt/kluch/data node bot/server/export-turns.mjs --days=30` |
| Копия базы | каждую ночь, `deploy/backup/` |
