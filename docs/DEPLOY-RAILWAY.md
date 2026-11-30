# Запуск на Railway

Один сервис из этого репозитория (ветка `main`, сборка по `Dockerfile`) и база PostgreSQL Railway.
Контейнер по порядку: применяет миграции базы → запускает веб-приложение (Mini App, API, вебхуки
обоих ботов) и воркер (уведомления, сроки броней) → подключает ботов (вебхуки, команды, кнопка
«Каталог»). Логика запуска: `scripts/railway-start.mjs`.

## Один раз
1. PostgreSQL добавлен **в этот же проект**, рядом с приложением (**+ New → Database → Add PostgreSQL**).
   База в другом проекте не подойдёт: ссылка `${{Postgres.DATABASE_URL}}` останется пустой.
2. Сервис из GitHub-репозитория, ветка `main`.
3. **Variables** сервиса (имена — строго так):

| Имя | Значение |
|---|---|
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `TELEGRAM_CLIENT_BOT_TOKEN` | токен клиентского бота из @BotFather |
| `TELEGRAM_ADMIN_BOT_TOKEN` | токен админ-бота из @BotFather |
| `OWNER_TELEGRAM_ID` | ваш числовой Telegram ID (бот @userinfobot) |
| `PORT` | `3000` |
| `MONOBANK_TOKEN` | по желанию — токен эквайринга monobank (web.monobank.ua → Еквайринг → токен; для проверки — тестовый с api.monobank.ua). Пусто = оплата картой скрыта |

4. **Settings → Networking → Generate Domain**, порт `3000`.
5. **Deploy**.

Задавать не нужно: `APP_BASE_URL` (берётся из домена Railway) и `TELEGRAM_WEBHOOK_SECRET`
(вычисляется из токена клиентского бота). Токены — только в Variables Railway, не в GitHub и не в чат.
Если токен когда-то попадал в чат или файл — сначала @BotFather → `/revoke`, и в Railway вставить новый.

Важно: подсказки **Suggested Variables** (Railway берёт имена из `.env.example`) сами не сохраняются.
Переменная действует, только когда у неё есть значение и изменения применены (**Deploy**);
пустое значение считается «не задано».

## Как проверить
В **Deploy Logs** по порядку:
`[start] applying database migrations` → `[start] web app is up, database is reachable` →
`[start] bots are connected: webhooks, commands and the Mini App button are set`.
Клиентский бот: `/start`, кнопка «Каталог» открывает Mini App. Админ-бот: `/start` → меню владельца,
кнопка «Панель» открывает панель (заказы, каталог, команда, настройки). Сотрудники входят в панель по
логину и паролю, которые владелец создаёт в разделе «Команда».

## Пока ожидает настройки
- Фото костюмов: нужно хранилище R2 (`S3_*`, `MEDIA_PUBLIC_BASE_URL`), без него бот честно пишет об этом.
- Каталог пуст: костюмы добавляются в панели — админ-бот → кнопка «Панель» → «Каталог».
- Новая Почта — этап 7.

## Если в логах
- `DATABASE_URL is not set` — добавить переменную `DATABASE_URL`. Если она есть, а 👁 показывает
  `empty string`: базы нет в этом проекте, или ссылку сохранили до создания базы — сохранить её
  заново и нажать **Redeploy** (не Restart).
- `bots are not connected yet, missing: …` — указано, чего не хватает: токена или домена.
- `bot setup failed` — неверный токен: @BotFather → `/mybots` → бот → **API Token**.
- `database migrations failed` — прислать эти строки разработчику, приложение не стартует до исправления.
