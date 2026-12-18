# DBVault Performance Benchmarks

Measured on **2026-12-17** using `dbvault v1.0.11` with streaming `gzip` compression, `SHA-256` integrity verification, and `AES-256-GCM` encryption enabled (`--compress --encrypt`).

## Summary Metrics

| Metric | Measured Value |
| :--- | :--- |
| **Largest database backed up** | **1,101 MB** (1.07 GiB / 1,154,438,847 bytes, 2,400,000 rows in PostgreSQL 18) |
| **Encrypted + compressed artifact size** | **50.70 MB** (53,163,069 bytes) |
| **Peak RAM usage (Backup)** | **190.1 MB** (`194,700 KB` max RSS via `/usr/bin/time -v`) |
| **Peak RAM usage (Restore)** | **215.6 MB** (`220,764 KB` max RSS via `/usr/bin/time -v`) |
| **Backup duration** | **9.53 s** operation time (**10.29 s** full CLI wall-clock) |
| **Restore duration** | **9.23 s** operation time (**9.82 s** full CLI wall-clock, 2,400,000 rows verified) |

## Testing Environment

- **OS / Kernel**: Linux `7.0.0-44-generic` (`x86_64`)
- **CPU**: 11th Gen Intel(R) Core(TM) i3-1115G4 @ 3.00GHz (4 cores)
- **System Memory**: 14 GiB RAM
- **Node.js**: `v24.16.0`
- **Database Engine**: PostgreSQL 18 (`postgres:18-alpine` Docker container) with host `pg_dump` / `pg_restore` 18.7
- **Storage**: Local disk (`tmpfs`)

## Reproduction

```bash
# 1. Start PostgreSQL 18 container and seed 2,400,000 rows (~1,101 MB)
docker run -d --name dbvault-bench-pg -p 15432:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=pgpass -e POSTGRES_DB=benchdb \
  postgres:18-alpine

PGPASSWORD=pgpass psql -h 127.0.0.1 -p 15432 -U postgres -d benchdb -c \
  "CREATE TABLE bench_records (id INT PRIMARY KEY, payload TEXT);
   INSERT INTO bench_records SELECT g, repeat(md5(g::text), 13) FROM generate_series(1, 2400000) g;"

# 2. Connect and benchmark encrypted compressed backup + restore
dbvault connect --type postgresql --host 127.0.0.1 --port 15432 --user postgres --password pgpass --database benchdb
/usr/bin/time -v dbvault backup --compress --encrypt --name bench-1gb
/usr/bin/time -v dbvault restore --id <BACKUP_ID> --force
```

