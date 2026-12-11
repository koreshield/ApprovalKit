#!/usr/bin/env bash
set -euo pipefail

umask 077

: "${PG_CONTAINER:?Set PG_CONTAINER to the PostgreSQL container name}"
: "${PG_DUMP_USER:?Set PG_DUMP_USER to the backup database user}"
: "${PG_DATABASE:=approvalkit}"
: "${BACKUP_DIR:=/var/backups/approvalkit}"
: "${R2_BUCKET:?Set R2_BUCKET to the target Cloudflare R2 bucket name}"
: "${R2_ENDPOINT:?Set R2_ENDPOINT to the Cloudflare R2 S3 endpoint URL}"
: "${BACKUP_ENCRYPTION_PASSPHRASE_FILE:?Set BACKUP_ENCRYPTION_PASSPHRASE_FILE to a mode-600 passphrase file}"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

timestamp=$(date -u +%Y%m%dT%H%M%SZ)
dump_file="$BACKUP_DIR/${PG_DATABASE}-${timestamp}.dump"
enc_file="${dump_file}.enc"
sha_file="${enc_file}.sha256"

docker exec "$PG_CONTAINER" pg_dump -U "$PG_DUMP_USER" -d "$PG_DATABASE" -Fc > "$dump_file"
if [ ! -s "$dump_file" ]; then
  echo "Backup dump is empty" >&2
  rm -f "$dump_file"
  exit 1
fi

openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt \
  -in "$dump_file" \
  -out "$enc_file" \
  -pass "file:${BACKUP_ENCRYPTION_PASSPHRASE_FILE}"

sha256sum "$enc_file" > "$sha_file"
rm -f "$dump_file"

aws --endpoint-url "$R2_ENDPOINT" s3 cp "$enc_file" "s3://${R2_BUCKET}/approvalkit/$(basename "$enc_file")"
aws --endpoint-url "$R2_ENDPOINT" s3 cp "$sha_file" "s3://${R2_BUCKET}/approvalkit/$(basename "$sha_file")"

date -u +%s > "$BACKUP_DIR/last-success-epoch"
echo "Uploaded encrypted backup $(basename "$enc_file") to R2 bucket ${R2_BUCKET}"
