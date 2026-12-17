#!/bin/sh
set -eu

umask 077

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Utworzono .env z .env.example."
fi

mkdir -p .secrets data/import
chmod 700 .secrets data/import
if [ ! -e data/import/.empty.backup ]; then
  : >data/import/.empty.backup
fi
chmod 444 data/import/.empty.backup

generate_secret() {
  target=$1
  bytes=$2
  if [ -s "$target" ]; then
    chmod 444 "$target"
    return
  fi
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 "$bytes" >"$target"
  else
    python3 -c 'import secrets,sys; print(secrets.token_urlsafe(int(sys.argv[2])))' "$target" "$bytes" >"$target"
  fi
  chmod 444 "$target"
}

generate_secret .secrets/master_key 32
generate_secret .secrets/service_token 32
generate_secret .secrets/settings_access_key 24

echo "Sekrety lokalne sa gotowe w .secrets/ (wartosci nie zostaly wyswietlone)."
echo "Opcjonalny backup importu umiesc w data/import/ i ustaw BOOTSTRAP_BACKUP_FILE_HOST w .env."
