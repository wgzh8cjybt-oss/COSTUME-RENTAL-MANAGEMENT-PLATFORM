# Запуск клиентского бота на Railway

Что запускается: один сервис (бот в режиме long polling + рассылка уведомлений) и база PostgreSQL.
Домен и HTTPS для бота не нужны. Они понадобятся позже, для Mini App.

1. Railway → проект → **New → Database → PostgreSQL**.
2. В том же проекте: **New → GitHub Repo →** `COSTUME-RENTAL-MANAGEMENT-PLATFORM`.
3. В сервисе бота: **Settings → Source → Branch** → `stage-2-core-and-client-bot` (пока код не влит в `main`).
4. В сервисе бота: **Variables** → добавить:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}` (ссылка на базу, Railway подставит сам);
   - `CLIENT_BOT_TOKEN` = токен из @BotFather (только здесь, никогда в GitHub и в чат);
   - `BOT_MODE` = `polling`.
5. **Deploy**. В логах должно быть: `applied migration ...` и `client bot @<имя> is connected`.
6. Написать боту `/start` в Telegram.

Важно: у сервиса бота должна быть ровно **одна** реплика (так задано в `railway.json`): два экземпляра в режиме
polling мешают друг другу.

Миграции применяются автоматически при каждом старте (`scripts/migrate.ts`), повторно ничего не применяется.
