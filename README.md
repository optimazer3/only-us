# Only Us — Still Here

Закрытое пространство для двоих. В MVP доступны календарь, фотодневник, желания, присутствие и касание, знаки любви, вопрос и ритуал дня, письма и уведомления. Данные и права проверяет сервер с PostgreSQL. Приложение устанавливается как PWA.

[Техническое задание](ONLY_US_SPEC.md) · [Интерактивный референс](reference/prototype.html) · [План разработки](docs/plan.md) · [Отчёт MVP](docs/mvp-report.md) · [API](docs/mvp-api.md) · [Контейнер и перенос на VPS](docs/container.md)

## Локальный запуск

Нужны Docker Compose, Rust 1.100.1 и Node.js 22.12 или новее. Используйте `npm.cmd` вместо `npm`, если PowerShell блокирует скрипт `npm.ps1`.

1. Скопируйте `.env.example` в `.env`. Задайте разные случайные пароли для `POSTGRES_ADMIN_PASSWORD` и `POSTGRES_PASSWORD`. В `DATABASE_URL` укажите `postgresql://only_us:<POSTGRES_PASSWORD>@127.0.0.1:5433/only_us`. Для пароля со спецсимволами примените URL-кодирование.
2. Запустите PostgreSQL из корня проекта.

   ```sh
   docker compose --env-file .env -f infra/compose.yaml up -d --wait
   ```

3. Создайте первый аккаунт и запустите backend из `backend/`. Команда bootstrap запрашивает пароль дважды без отображения ввода. Проверка и применение миграций выполняются при запуске каждой команды.

   ```sh
   cargo run --locked -- bootstrap --login YOUR_LOGIN --name "Ваше имя"
   cargo run --locked -- serve
   ```

4. В отдельном терминале из `frontend/` запустите React.

   ```sh
   npm ci
   npm run dev
   ```

5. Откройте [Only Us на localhost](http://localhost:5173), войдите и перейдите в настройки пары. Создайте приглашение и откройте ссылку в отдельном профиле браузера для второго аккаунта.

Для локальной работы с уже запущенным PostgreSQL вместо Compose достаточно отдельной UTF-8 базы, пользовательской роли с правами владельца этой базы и соответствующего `DATABASE_URL`. Для управляемого восстановления пароля используйте `cargo run --locked -- reset-password --login YOUR_LOGIN`. Команда отзывает прежние сессии аккаунта.

Для создания первого аккаунта через браузер выполните `cargo run --locked -- setup-link` из `backend/` и откройте выданную ссылку. Она одноразовая и действует 30 минут.

### Подготовленное окружение Windows

На этой машине портативный PostgreSQL и Rust находятся в `D:\OnlyUs-Codex-Local`. Рабочая БД `only_us` и тестовая `only_us_foundation_test` слушают через PostgreSQL на `127.0.0.1:5433`. Локальные реквизиты рабочей БД находятся в `app.env` рядом с инструментами.

Чтобы создать свой первый аккаунт в рабочей БД, запустите в PowerShell блок ниже. Пароль аккаунта вводится в ответ на приглашение терминала.

```powershell
$onlyUsLocal = 'D:\OnlyUs-Codex-Local'
$env:Path = "$onlyUsLocal\mingw64\bin;$env:Path"
Get-Content -LiteralPath "$onlyUsLocal\app.env" | ForEach-Object {
    $name, $value = $_ -split '=', 2
    [Environment]::SetEnvironmentVariable($name, $value, 'Process')
}
& "$onlyUsLocal\target\release\only-us.exe" bootstrap --login YOUR_LOGIN --name "Ваше имя"
```

Для ручного запуска уже собранного backend используйте тот же блок с командой `serve` вместо `bootstrap`. Для frontend из `frontend/` доступна команда `npm.cmd run preview`.

## Проверки

- Из `backend/` выполните `cargo fmt --check` и `cargo clippy --locked --all-targets -- -D warnings`. Для `cargo test --locked` задайте в окружении `DATABASE_URL` локальной тестовой PostgreSQL с правом `CREATEDB`. SQLx выделяет и мигрирует новые базы для интеграционных тестов.
- Из `frontend/` выполните `npm run build`. Для Playwright используйте `npx playwright install chromium` или задайте `ONLY_US_CHROMIUM` с путём к установленному Chromium. Команда `npm run test:e2e -- prototype.spec.ts` открывает утверждённый HTML.
- Для `npm run test:e2e -- foundation.spec.ts` запустите backend и frontend с отдельной чистой тестовой PostgreSQL, создайте первый тестовый аккаунт через bootstrap и задайте `ONLY_US_TEST_LOGIN` и `ONLY_US_TEST_PASSWORD` в терминале Playwright. Тест создаёт второго участника и меняет настройки пары, поэтому при повторном прогоне используйте новую тестовую базу.
- Для `npm run test:e2e -- mvp.spec.ts` соберите frontend и запустите backend с `STATIC_DIR`, указывающим на `frontend/dist`. Укажите адрес в `ONLY_US_TEST_ORIGIN`, заранее создайте оба тестовых аккаунта через приглашение. В `ONLY_US_MVP_LOGIN` передайте логин первого аккаунта, для второго используйте `mvp-second`. `ONLY_US_MVP_PASSWORD` задаёт общий пароль только для этих тестовых аккаунтов. Каждый прогон требует свежей пары.
