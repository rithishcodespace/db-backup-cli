#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$REPO_ROOT/dist/src/index.js"
PG_IMAGE="${PG_IMAGE:-postgres:16-alpine}"

if [ ! -f "$CLI" ]; then
  echo "ERROR: $CLI not found. Run 'npm run build:all' first." >&2
  exit 1
fi

TMPDIR="$(mktemp -d)"
TMPHOME="$(mktemp -d)"
export HOME="$TMPHOME"
export DATABASE_URL="file:$TMPHOME/.db-backup/backup-meta.db"

cleanup() {
  docker rm -f dbvault-ci-s3 dbvault-ci-pg dbvault-ci-mysql dbvault-ci-mongo >/dev/null 2>&1 || true
  rm -rf "$TMPDIR" "$TMPHOME"
}
trap cleanup EXIT

echo "=== 1. Fresh HOME + dbvault doctor ==="
(
  cd "$TMPDIR"
  node "$CLI" --version
  node "$CLI" doctor
)

echo "=== 2. SQLite E2E (connect -> backup --compress --encrypt -> restore -> prune dry-run) ==="
sqlite3 "$TMPDIR/test.db" "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users (name) VALUES ('Alice'),('Bob');"
(
  cd "$TMPDIR"
  node "$CLI" connect --type sqlite --database "$TMPDIR/test.db"
  node "$CLI" backup --compress --encrypt --name sqlite-ci
)
SQLITE_ID=$(sqlite3 "$TMPHOME/.db-backup/backup-meta.db" "SELECT id FROM BackupJob WHERE backupName='sqlite-ci' LIMIT 1;")
sqlite3 "$TMPDIR/test.db" "DROP TABLE users;"
printf "y\n" | (cd "$TMPDIR" && node "$CLI" restore --id "$SQLITE_ID" --force)
SQLITE_OUT=$(sqlite3 "$TMPDIR/test.db" "SELECT name FROM users ORDER BY id;" | tr '\n' ',')
[ "$SQLITE_OUT" = "Alice,Bob," ] || { echo "SQLite restore mismatch: $SQLITE_OUT"; exit 1; }
node "$CLI" prune --days 0 --dry-run

echo "=== 3. S3-compatible (SeaweedFS) E2E ==="
docker rm -f dbvault-ci-s3 >/dev/null 2>&1 || true
docker run -d --name dbvault-ci-s3 -p 19000:9000 chrislusf/seaweedfs:latest server -s3 -s3.port=9000 -master.volumeSizeLimitMB=64 >/dev/null
for i in $(seq 1 30); do curl -sf -o /dev/null http://127.0.0.1:19000/ && break; sleep 1; done
sleep 2
node -e "const { S3Client, CreateBucketCommand } = require('$REPO_ROOT/node_modules/@aws-sdk/client-s3'); const s3 = new S3Client({ region: 'us-east-1', endpoint: 'http://127.0.0.1:19000', forcePathStyle: true, credentials: { accessKeyId: 'testkey', secretAccessKey: 'testsecret' } }); s3.send(new CreateBucketCommand({ Bucket: 'dbvault-ci' })).then(() => console.log('S3 bucket created'));"
sqlite3 "$TMPDIR/s3.db" "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items (label) VALUES ('s3-one'),('s3-two');"
(
  cd "$TMPDIR"
  node "$CLI" connect --type sqlite --database "$TMPDIR/s3.db"
  node "$CLI" storage add --type s3 --name s3-ci --bucket dbvault-ci --region us-east-1 --access-key testkey --secret-key testsecret --endpoint http://127.0.0.1:19000 --force-path-style
  node "$CLI" backup --storage s3-ci --compress --encrypt --name s3-ci-bk
)
S3_ID=$(sqlite3 "$TMPHOME/.db-backup/backup-meta.db" "SELECT id FROM BackupJob WHERE backupName='s3-ci-bk' LIMIT 1;")
sqlite3 "$TMPDIR/s3.db" "DROP TABLE items;"
printf "y\n" | (cd "$TMPDIR" && node "$CLI" restore --id "$S3_ID" --force)
S3_OUT=$(sqlite3 "$TMPDIR/s3.db" "SELECT label FROM items ORDER BY id;" | tr '\n' ',')
[ "$S3_OUT" = "s3-one,s3-two," ] || { echo "S3 restore mismatch: $S3_OUT"; exit 1; }
docker rm -f dbvault-ci-s3 >/dev/null 2>&1 || true

echo "=== 4. PostgreSQL E2E ($PG_IMAGE) ==="
docker rm -f dbvault-ci-pg >/dev/null 2>&1 || true
docker run -d --name dbvault-ci-pg -p 15432:5432 -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=pgpass -e POSTGRES_DB=appdb "$PG_IMAGE" >/dev/null
for i in $(seq 1 30); do PGPASSWORD=pgpass psql -h 127.0.0.1 -p 15432 -U postgres -d appdb -c "SELECT 1;" >/dev/null 2>&1 && break; sleep 1; done
PGPASSWORD=pgpass psql -h 127.0.0.1 -p 15432 -U postgres -d appdb -c "CREATE TABLE orders (id SERIAL PRIMARY KEY, item TEXT); INSERT INTO orders (item) VALUES ('pg-1'),('pg-2');"
(
  cd "$TMPDIR"
  node "$CLI" connect --type postgresql --host 127.0.0.1 --port 15432 --user postgres --password pgpass --database appdb
  node "$CLI" backup --compress --encrypt --name pg-ci
)
PG_ID=$(sqlite3 "$TMPHOME/.db-backup/backup-meta.db" "SELECT id FROM BackupJob WHERE backupName='pg-ci' LIMIT 1;")
PGPASSWORD=pgpass psql -h 127.0.0.1 -p 15432 -U postgres -d appdb -c "DROP TABLE orders;"
printf "y\n" | (cd "$TMPDIR" && node "$CLI" restore --id "$PG_ID" --force)
PG_OUT=$(PGPASSWORD=pgpass psql -h 127.0.0.1 -p 15432 -U postgres -d appdb -t -A -c "SELECT item FROM orders ORDER BY id;" | tr '\n' ',')
[ "$PG_OUT" = "pg-1,pg-2," ] || { echo "PostgreSQL restore mismatch: $PG_OUT"; exit 1; }
docker rm -f dbvault-ci-pg >/dev/null 2>&1 || true

echo "=== 5. MySQL 8.0 E2E ==="
mkdir -p "$TMPDIR/bin"
cat <<'EOF' > "$TMPDIR/bin/mysqldump"
#!/bin/sh
for a in "$@"; do a=$(printf '%s' "$a" | sed 's/13306/3306/g'); set -- "$@" "$a"; shift; done
exec docker exec -i -e MYSQL_PWD="$MYSQL_PWD" dbvault-ci-mysql mysqldump "$@"
EOF
cat <<'EOF' > "$TMPDIR/bin/mysql"
#!/bin/sh
for a in "$@"; do a=$(printf '%s' "$a" | sed 's/13306/3306/g'); set -- "$@" "$a"; shift; done
exec docker exec -i -e MYSQL_PWD="$MYSQL_PWD" dbvault-ci-mysql mysql "$@"
EOF
chmod +x "$TMPDIR/bin/mysqldump" "$TMPDIR/bin/mysql"

docker rm -f dbvault-ci-mysql >/dev/null 2>&1 || true
docker run -d --name dbvault-ci-mysql -p 13306:3306 -v /tmp:/tmp -e MYSQL_ROOT_PASSWORD=rootpass -e MYSQL_DATABASE=appdb mysql:8.0 >/dev/null
for i in $(seq 1 45); do docker exec dbvault-ci-mysql mysqladmin ping -h 127.0.0.1 -uroot -prootpass --silent >/dev/null 2>&1 && break; sleep 1; done
docker exec dbvault-ci-mysql mysql -uroot -prootpass appdb -e "CREATE TABLE products (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100)); INSERT INTO products (name) VALUES ('m-1'),('m-2');"
(
  cd "$TMPDIR"
  PATH="$TMPDIR/bin:$PATH" node "$CLI" connect --type mysql --host 127.0.0.1 --port 13306 --user root --password rootpass --database appdb
  PATH="$TMPDIR/bin:$PATH" node "$CLI" backup --compress --encrypt --name mysql-ci
)
MYSQL_ID=$(sqlite3 "$TMPHOME/.db-backup/backup-meta.db" "SELECT id FROM BackupJob WHERE backupName='mysql-ci' LIMIT 1;")
docker exec dbvault-ci-mysql mysql -uroot -prootpass appdb -e "DROP TABLE products;"
printf "y\n" | (cd "$TMPDIR" && PATH="$TMPDIR/bin:$PATH" node "$CLI" restore --id "$MYSQL_ID" --force)
MYSQL_OUT=$(docker exec dbvault-ci-mysql mysql -uroot -prootpass -N -B appdb -e "SELECT name FROM products ORDER BY id;" | tr '\n' ',')
[ "$MYSQL_OUT" = "m-1,m-2," ] || { echo "MySQL restore mismatch: $MYSQL_OUT"; exit 1; }
docker rm -f dbvault-ci-mysql >/dev/null 2>&1 || true

echo "=== 6. MongoDB 7 E2E ==="
cat <<'EOF' > "$TMPDIR/bin/mongodump"
#!/bin/sh
for a in "$@"; do a=$(printf '%s' "$a" | sed 's/17017/27017/g'); set -- "$@" "$a"; shift; done
exec docker exec -i dbvault-ci-mongo mongodump "$@"
EOF
cat <<'EOF' > "$TMPDIR/bin/mongorestore"
#!/bin/sh
for a in "$@"; do a=$(printf '%s' "$a" | sed 's/17017/27017/g'); set -- "$@" "$a"; shift; done
exec docker exec -i dbvault-ci-mongo mongorestore "$@"
EOF
chmod +x "$TMPDIR/bin/mongodump" "$TMPDIR/bin/mongorestore"

docker rm -f dbvault-ci-mongo >/dev/null 2>&1 || true
docker run -d --name dbvault-ci-mongo -p 17017:27017 -v /tmp:/tmp mongo:7 >/dev/null
for i in $(seq 1 30); do docker exec dbvault-ci-mongo mongosh --quiet --eval "db.runCommand({ ping: 1 })" >/dev/null 2>&1 && break; sleep 1; done
docker exec dbvault-ci-mongo mongosh --quiet appdb --eval "db.orders.insertMany([{ item: 'b1' }, { item: 'b2' }]);" >/dev/null
(
  cd "$TMPDIR"
  PATH="$TMPDIR/bin:$PATH" node "$CLI" connect --type mongodb --host 127.0.0.1 --port 17017 --database appdb
  PATH="$TMPDIR/bin:$PATH" node "$CLI" backup --compress --encrypt --name mongo-ci
)
MONGO_ID=$(sqlite3 "$TMPHOME/.db-backup/backup-meta.db" "SELECT id FROM BackupJob WHERE backupName='mongo-ci' LIMIT 1;")
docker exec dbvault-ci-mongo mongosh --quiet appdb --eval "db.orders.drop();" >/dev/null
printf "y\n" | (cd "$TMPDIR" && PATH="$TMPDIR/bin:$PATH" node "$CLI" restore --id "$MONGO_ID" --force)
MONGO_OUT=$(docker exec dbvault-ci-mongo mongosh --quiet appdb --eval "db.orders.find({}, { _id: 0 }).sort({ item: 1 }).toArray().map(d => d.item).join(',')")
[ "$MONGO_OUT" = "b1,b2" ] || { echo "MongoDB restore mismatch: $MONGO_OUT"; exit 1; }
docker rm -f dbvault-ci-mongo >/dev/null 2>&1 || true

echo "✅ ALL LIVE E2E TESTS PASSED!"
