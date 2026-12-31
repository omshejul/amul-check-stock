#!/bin/bash
# Daily verified copy of the live database. Needs root, docker and sqlite3 on the host.
set -euo pipefail
umask 077
target=${1:-/srv/amul-backups/daily}
data=$(docker inspect amul-check-stock --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}')
test -f "$data/stock-checker.db"
mkdir -p "$target"
file="$target/stock-checker-$(date +%Y%m%d).db"
trap 'rm -f "$file.tmp" "$file.tmp-shm" "$file.tmp-wal"' EXIT
sqlite3 -readonly "$data/stock-checker.db" ".timeout 10000" ".backup '$file.tmp'"
test "$(sqlite3 -readonly "$file.tmp" 'pragma integrity_check')" = ok
mv "$file.tmp" "$file"
find "$target" -name 'stock-checker-*.db' -mtime +14 -delete
