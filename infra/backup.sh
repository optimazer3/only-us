#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -ne 4 || ( $1 != backup && $1 != restore ) ]]; then
    printf 'Usage: %s backup|restore ENV_FILE COMPOSE_PROJECT ARCHIVE.tar.gpg\n' "$0" >&2
    exit 2
fi

operation=$1
env_file=$2
project=$3
archive=$4
infra=$(cd -- "$(dirname -- "$0")" && pwd)
compose=(docker compose --env-file "$env_file" --project-name "$project" -f "$infra/compose.container.yaml")
work=$(mktemp -d)
resume=0
cleanup() {
    if [[ $resume -eq 1 ]]; then "${compose[@]}" start app >&2 || true; fi
    rm -f -- "$work/database.dump" "$work/media.tar"
    if [[ -v encrypted ]]; then rm -f -- "$encrypted"; fi
    rmdir -- "$work"
}
trap cleanup EXIT

if [[ $operation == backup ]]; then
    : "${ONLY_US_BACKUP_RECIPIENT:?Set the full fingerprint of the trusted backup key}"
    if [[ -e "$archive" ]]; then printf '%s already exists\n' "$archive" >&2; exit 1; fi
    # Stop writers while taking the database and volume snapshots.
    if [[ -n $("${compose[@]}" ps --status running -q app) ]]; then
        "${compose[@]}" stop app >&2
        resume=1
    fi
    "${compose[@]}" exec -T postgres pg_dump -Fc -U only_us only_us > "$work/database.dump"
    "${compose[@]}" run --rm --no-deps -T --entrypoint tar app --exclude='./.pending-*' --exclude='*/.preview-*.tmp' -C /app/media -cf - . > "$work/media.tar"
    if [[ $resume -eq 1 ]]; then "${compose[@]}" start app >&2; resume=0; fi
    encrypted=$(mktemp -- "$archive.XXXXXX")
    tar -C "$work" -cf - database.dump media.tar |
        gpg --batch --encrypt --recipient "$ONLY_US_BACKUP_RECIPIENT" > "$encrypted"
    ln -- "$encrypted" "$archive"
else
    # Require both an uninitialized DB and an empty volume in a separate Compose project.
    "${compose[@]}" up -d --wait postgres >&2
    if [[ -n $("${compose[@]}" exec -T postgres psql -U only_us -d only_us -Atc "select 1 from pg_tables where schemaname = 'public' limit 1") ]]; then
        printf 'Restore needs a fresh Compose project with an empty database.\n' >&2
        exit 1
    fi
    "${compose[@]}" run --rm --no-deps -T --entrypoint sh app -ec 'test -z "$(ls -A /app/media)"'
    # Check the encrypted envelope before either volume is written.
    gpg --quiet --decrypt -- "$archive" | python3 -c '
import pathlib, shutil, sys, tarfile
target = pathlib.Path(sys.argv[1])
allowed = {"database.dump", "media.tar"}
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
    for member in archive:
        if member.name not in allowed or not member.isfile():
            raise SystemExit("Unexpected backup entry")
        allowed.remove(member.name)
        with archive.extractfile(member) as source, (target / member.name).open("xb") as output:
            shutil.copyfileobj(source, output)
if allowed:
    raise SystemExit("Incomplete backup")
# Drain the pipe so gpg can verify the complete encrypted stream.
while sys.stdin.buffer.read(65536):
    pass
' "$work"
    python3 - "$work/media.tar" <<'PY'
import re
import sys
import tarfile

identifier = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
with tarfile.open(sys.argv[1]) as archive:
    for member in archive:
        name = member.name.removeprefix("./")
        if member.isdir() and (name in {"", "."} or re.fullmatch(identifier, name)):
            continue
        if member.isfile() and re.fullmatch(identifier + r"/(?:(?:image|thumb|preview-card|preview-small)\.jpg|video\.(?:mp4|mov|webm))", name):
            continue
        raise SystemExit("Unexpected media archive entry")
PY
    "${compose[@]}" run --rm --no-deps -T --entrypoint tar app -C /app/media --no-same-owner -xf - < "$work/media.tar"
    "${compose[@]}" exec -T postgres pg_restore --single-transaction --exit-on-error --no-owner --no-acl -U only_us -d only_us < "$work/database.dump"
fi
