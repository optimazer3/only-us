# Тестовый стенд Only Us

| Окружение | Сайт | Ветка выпуска | Проект Docker Compose | Локальный порт приложения |
| --- | --- | --- | --- | --- |
| Тест | [test.onlyus.site](https://test.onlyus.site) | `test` | `only-us-test` | 3081 |
| Основное | [onlyus.site](https://onlyus.site) | `main` после приёмки | `only-us-container` | 3080 |

Тестовый проект работает в `/opt/only-us-test`. Основной проект работает в `/opt/only-us-container`. У каждого проекта собственная PostgreSQL, база `only_us`, Docker-тома данных и фотографий, VAPID-ключ и учётные записи. Cookie и сервис-воркеры ограничены доменом своего окружения.

## Как выпустить обновление

1. Начните работу от `test`, проверьте изменения локально и отправьте коммит в `test` на GitHub.
2. Соберите образ с тегом `only-us:test-<commit>` и разверните его в проекте `only-us-test`. Если меняются миграции, заранее сделайте копию тестовой базы. Сохраните тег проверяемого образа и ссылку на коммит.
3. Проверьте тестовый сайт и пользовательские сценарии. Передайте владельцу ссылку на сайт и коммит для приёмки.
4. После явного подтверждения владельца продвиньте одобренный коммит в `main`. Сделайте резервную копию основной базы и медиа, проверьте миграции на копии и выкатите уже проверенный образ в основной проект. Проверьте HTTPS и работу текущих аккаунтов.

GitHub хранит код. Публикация ветки сама по себе не запускает развёртывание. Для операции на VPS всегда задавайте и имя проекта, и путь к его файлу окружения.

## Доступ к PostgreSQL через pgAdmin

Подключайтесь через SSH. Для встроенного туннеля pgAdmin на вкладке **SSH Tunnel** включите **Use SSH tunneling**, укажите адрес VPS, порт `22`, пользователя SSH и его **Identity file**. На вкладке **Connection** укажите внутренний адрес контейнера PostgreSQL, порт `5432`, базу `only_us` и роль `only_us`. Пароль берётся из `POSTGRES_PASSWORD` файла `.env.container` выбранного проекта. [Настройка подключения в pgAdmin](https://www.pgadmin.org/docs/pgadmin4/latest/server_dialog.html)

Текущий внутренний адрес PostgreSQL можно узнать на VPS для нужного проекта.

```bash
project=only-us-test
directory=/opt/only-us-test
docker=/opt/only-us-container/only-us-docker
container=$("$docker" compose -p "$project" --env-file "$directory/.env.container" \
  -f "$directory/infra/compose.container.yaml" ps -q postgres)
"$docker" inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$container"
```

Для основного окружения подставьте `only-us-container` и `/opt/only-us-container`. Порт PostgreSQL доступен внутри Docker-сети. Туннель можно открыть и отдельно через OpenSSH. При таком подключении в pgAdmin используется адрес `127.0.0.1` и выбранный локальный порт.
