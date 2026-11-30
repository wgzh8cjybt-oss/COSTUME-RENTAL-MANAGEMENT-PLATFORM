-- D-065 (owner 30.11.2026): the client bot and the Mini App speak Ukrainian to everyone.
-- Data only: customers who were given Russian automatically (Telegram language) now get Ukrainian
-- messages too. No columns change; the Russian texts stay prepared.
UPDATE "Customer" SET "locale" = 'uk' WHERE "locale" = 'ru';
