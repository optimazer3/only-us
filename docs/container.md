# Контейнер Only Us

Один образ Only Us содержит release-сборку Axum и статические файлы React. PostgreSQL запускается отдельным контейнером с постоянным томом. Снаружи Docker приложение принимает запросы на `127.0.0.1:3080`. Публичный HTTPS-прокси направляет туда и страницы, и API.

## Собрать и передать образ

Из корня репозитория соберите образ под архитектуру VPS. Для сервера x86-64 используйте `linux/amd64`, для ARM64 укажите `linux/arm64`.

```sh
docker build --platform linux/amd64 -t only-us:foundation .
docker image save only-us:foundation | gzip > only-us-foundation.tar.gz
sha256sum only-us-foundation.tar.gz > only-us-foundation.tar.gz.sha256
```

Передайте на VPS архив, контрольную сумму и каталог `infra/` либо клонируйте репозиторий для файлов Compose. Проверьте сумму в каталоге архива и загрузите образ.

```sh
sha256sum -c only-us-foundation.tar.gz.sha256
gzip -dc only-us-foundation.tar.gz | docker image load
```

## Запустить на VPS

В каталоге проекта создайте локальный файл окружения с ограниченными правами.

```sh
umask 077
cp infra/container.env.example .env.container
```

- В `APP_ORIGIN` укажите публичный HTTPS-адрес, например `https://only-us.example.com`, без завершающего слеша.
- Задайте два разных случайных пароля для `POSTGRES_ADMIN_PASSWORD` и `POSTGRES_PASSWORD`. Для `DATABASE_URL` укажите `postgresql://only_us:<POSTGRES_PASSWORD>@postgres:5432/only_us`. Если пароль содержит спецсимволы, закодируйте их в URL.
- `ONLY_US_HTTP_PORT` задаёт локальный порт для обратного прокси. PostgreSQL доступен внутри сети Compose.

```sh
docker compose --env-file .env.container -f infra/compose.container.yaml up -d --wait
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/healthz
```

Назначьте DNS-запись поддомена на VPS. Для уже работающего Caddy добавьте отдельный блок сайта и проверьте конфигурацию перед перезагрузкой.

```caddyfile
only-us.example.com {
    reverse_proxy 127.0.0.1:3080
}
```

На чистой базе выпустите одноразовую ссылку настройки. Откройте её в браузере и создайте первый аккаунт. Ссылка действует 30 минут.

```sh
docker compose --env-file .env.container -f infra/compose.container.yaml \
  exec app /usr/local/bin/only-us setup-link
```

Убедитесь, что `/healthz` через публичный HTTPS-адрес возвращает 204, и войдите через `/login`. Данные PostgreSQL сохраняются в томе Compose `only-us-container_database`.

## Проверки образа

Локальная сборка для `linux/amd64` проверена в WSL. Через тестовый HTTPS-прокси проверены браузерная регистрация первого аккаунта в Chromium на ширине 390 px, вход с Secure-cookie, одноразовое приглашение второго аккаунта, проверка Origin и отзыв отдельной сессии. Приложение работало от UID 10001 с файловой системой контейнера в режиме чтения. Rust fmt, Clippy и три интеграционных теста с PostgreSQL прошли.
