# DBVault 🛡️

<div align="center">

[![npm version](https://img.shields.io/npm/v/dbvault.svg?style=for-the-badge&logo=npm&logoColor=white)](https://www.npmjs.com/package/dbvault)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D%2018.0.0-43853D?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://hub.docker.com/r/rithish2006/dbvault)
[![Tests](https://img.shields.io/badge/Tests-120%20Passed-success?style=for-the-badge&logo=checkmarx&logoColor=white)](https://github.com/rithishcodespace/db-backup-cli)

**A production-grade, distributed database disaster recovery and automated backup platform.**  
Featuring Point-In-Time Recovery (PITR), BullMQ asynchronous worker queues, multi-cloud storage (AWS S3 & Local), AES-256-GCM encryption, OpenAPI 3.0 specifications, and a real-time companion telemetry web dashboard.

```bash
npm install -g dbvault
# or execute directly with npx
npx dbvault --help
```

[Features](#-key-features) • [System Architecture](#-system-architecture) • [Visual Showcase](#-visual-showcase) • [Quick Start](#-quick-start) • [Workflow Guide](#-end-to-end-cli-flow-user-guide) • [Data Pipeline](#-streaming-backup--recovery-pipeline) • [Command Reference](#-complete-cli-command-reference) • [PITR Engine](#-postgresql-point-in-time-recovery-pitr) • [API & Swagger](#-openapi--swagger-documentation) • [Docker Runtime](#-production-container-runtime)

</div>

---

## 📸 Visual Showcase

### 1. Proactive Health Diagnostics (`dbvault doctor`)
The built-in diagnostic engine validates Node.js versions, configuration health, Docker daemon states, Redis connectivity, database access, keystores, and microservice HTTP endpoints before executing critical jobs.

<div align="center">
  <img src="https://raw.githubusercontent.com/rithishcodespace/db-backup-cli/main/docs/images/cli-doctor.png" alt="DB Backup Doctor Diagnostics" width="780" />
</div>

---

### 2. Companion Real-Time Monitoring Dashboard
A modern React + Vite monitoring dashboard providing 24-hour reliability metrics, queue saturation rates, live active backup tracking, and complete execution histories.

<div align="center">
  <img src="https://raw.githubusercontent.com/rithishcodespace/db-backup-cli/main/docs/images/dashboard-overview.png" alt="Companion Dashboard Overview" width="950" />
</div>

---

### 3. Distributed Microservices Health Matrix
Live ping telemetry monitoring all 9 microservices, database workers, Redis connection state, and BullMQ worker process allocations.

<div align="center">
  <img src="https://raw.githubusercontent.com/rithishcodespace/db-backup-cli/main/docs/images/dashboard-health-matrix.png" alt="Microservices Health Matrix" width="950" />
</div>

---

### 4. Real-Time Log Inspector & Live Socket Stream
Real-time log streaming directly from worker execution containers, featuring severity filtering (INFO, WARN, ERROR), job ID correlation, and auto-scrolling telemetry.

<div align="center">
  <img src="https://raw.githubusercontent.com/rithishcodespace/db-backup-cli/main/docs/images/dashboard-log-stream.png" alt="Real-time Log Inspector" width="950" />
</div>

---

## 🏗️ System Architecture

**DBVault** employs an all-in-one containerized microservices architecture with an asynchronous, event-driven queue pipeline powered by **BullMQ** and **Redis**. Long-running database dumps never block the CLI or HTTP request threads; instead, backup and restore jobs are dispatched through supervised worker engines with automatic retry policies, credential scrubbing, and atomic storage handoffs.

<div align="center">
  <img src="https://raw.githubusercontent.com/rithishcodespace/db-backup-cli/main/docs/images/architecture.png" alt="DBVault System Architecture" width="100%" />
</div>

> **Security & Concurrency Architecture Highlights**:
> 1. **Single Public Port Security**: Port **`3000`** is the **only** port exposed to the host machine. All inter-service communications (Redis `:6379`, Orchestrator `:3001`, Workers `:3010-:3013`, Scheduler `:3020`, Storage `:3030`, Notification `:3040`, and Metadata `:3005`) communicate strictly across container-internal loopback (`127.0.0.1`), preventing any external network exposure of internal subsystems.
> 2. **Least Privilege Container**: The production container executes under the dedicated non-root user **`dbvault`** (`UID:GID 10001:10001`), ensuring container processes cannot compromise host environments.
> 3. **Single Metadata Service Boundary**: The **Metadata Service** is the **sole owner** of `backup-meta.db`. No other microservice or CLI process accesses SQLite directly or imports Prisma. Database access is encapsulated behind this dedicated HTTP service boundary (`MetadataClient`), eliminating cross-process file locking contention. SQLite runs in `WAL` mode (`busy_timeout = 5000ms`, `synchronous = NORMAL`) for high-throughput, crash-resilient persistence.


---

## 🌟 Key Features

* **Multi-Engine Backup & Restore**: Native, zero-disk-overhead streaming support for **PostgreSQL**, **MySQL / MariaDB**, **MongoDB**, and **SQLite**.
* **PostgreSQL Point-In-Time Recovery (PITR)**: Continuous Write-Ahead Log (WAL) archiving via PostgreSQL's `archive_command`, timeline inspection, and timestamp recovery (`recovery_target_time`).
* **MySQL Binary Log Incremental Chains**: Automated incremental backups tracking `mysqlbinlog` position intervals relative to full base level-0 dumps.
* **Asynchronous Distributed Queues**: Powered by **BullMQ** and **Redis** for concurrency management, automatic backoff retries, and job state isolation.
* **Bank-Grade AES-256-GCM Encryption**: Payloads encrypted before storage with unique IVs, auth tags, and an isolated local keystore (`dbvault key`).
* **Multi-Cloud Storage Targets**: Seamless destination abstraction supporting local disks and AWS S3 buckets (with presigned URLs and streaming uploads).
* **Automated Cron Scheduling**: Persistent cron schedules (`dbvault schedule`) managed through an autonomous background scheduler daemon.
* **Proactive Diagnostics (`dbvault doctor`)**: Real-time evaluation of daemon health, host directories, port collisions, keystores, and container health.
* **On-Demand Infrastructure Lifecycle Manager (`dbvault infra`)**: Autonomous Docker Compose adapter to start, stop, restart, and inspect service health on demand.
* **Interactive Onboarding (`dbvault init`)**: Beautiful step-by-step terminal wizard powered by `@clack/prompts`.
* **Complete OpenAPI 3.0 & Swagger UI**: Interactive API documentation hosted at `http://localhost:3000/api-docs`.
* **Zero Credential Leaks**: Custom Winston logging pipeline automatically scrubs passwords, API keys, S3 secrets, and connection URIs from stdout and log files.

---

## 🚀 Quick Start

### Prerequisites
- **Node.js** `>= 18.0.0`
- **Docker** & **Docker Compose** (for the all-in-one production runtime)

### 1. Installation

#### Global Installation (Recommended)
Install globally to use `dbvault` across any project or terminal session:
```bash
npm install -g dbvault
dbvault --help
```

You can also run commands on the fly without global installation using `npx`:
```bash
npx dbvault doctor
npx dbvault backup --compress --encrypt
```

#### Project Dependency Integration (`package.json`)
Install `dbvault` as a dev dependency to automate backups within your Node.js application scripts and CI/CD pipelines:
```bash
npm install --save-dev dbvault
```

Add automated disaster recovery scripts directly into your `package.json`:
```json
{
  "scripts": {
    "db:doctor": "dbvault doctor",
    "db:backup": "dbvault backup --compress --encrypt",
    "db:backup:s3": "dbvault backup --storage s3 --compress --encrypt --async",
    "db:restore": "dbvault restore --id $BACKUP_ID --drop-existing",
    "db:status": "dbvault status"
  }
}
```

#### Install From Source
```bash
git clone https://github.com/rithishcodespace/db-backup-cli.git
cd db-backup-cli
npm install
npm run build:all
npm link
```

### 2. First-Time Setup Wizard
Run the onboarding wizard to configure database credentials, default storage, and encryption keys:
```bash
dbvault init
```

### 3. Start the Production Runtime & Verify
Start the all-in-one container and verify environment health:
```bash
# Start the production container and await microservice readiness
dbvault start

# Inspect running container and supervised microservices
dbvault status

# Run proactive health diagnostics
dbvault doctor
```

### 4. Execute Backups & Manage Lifecycle
```bash
# Perform a full backup with compression
dbvault backup --type full --compress

# Perform an AES-256 encrypted backup to AWS S3
dbvault backup --storage s3 --encrypt

# Stream or tail worker execution logs
dbvault logs --tail 25

# Gracefully stop the runtime (all backup files & volumes safely preserved)
dbvault stop
```

### 5. Uninstallation
To completely remove the global CLI:
```bash
npm uninstall -g dbvault
```

---

## 🔄 End-to-End CLI Flow User Guide

The following flowchart illustrates the typical operational lifecycle of a production database disaster recovery setup using **DBVault**:

<div align="center">
  <img src="https://raw.githubusercontent.com/rithishcodespace/db-backup-cli/main/docs/images/cli-flow.png" alt="DBVault CLI Operational Lifecycle" width="480" />
</div>

### Stage 1: Initial Setup & Environment Verification
1. Run the interactive onboarding wizard to configure database credentials, default storage target, and initial encryption keys:
   ```bash
   dbvault init
   ```
2. Inspect environment health, required ports, Redis, Docker, and file permissions:
   ```bash
   dbvault doctor
   ```
3. Start the production runtime container:
   ```bash
   dbvault start
   dbvault status
   ```

### Stage 2: Database Connection & Verification
Connect your active database and test connectivity across any supported engine (PostgreSQL, MySQL, MongoDB, SQLite):
```bash
# PostgreSQL
dbvault connect --type postgresql --host localhost --port 5432 --user postgres --password secret --database my_production_db

# MySQL / MariaDB
dbvault connect --type mysql --host localhost --port 3306 --user root --password secret --database app_db

# MongoDB
dbvault connect --type mongodb --host localhost --port 27017 --database store_db

# SQLite
dbvault connect --type sqlite --database ./data/app.db
```
Verify the active configuration and service connectivity at any time:
```bash
dbvault config check
```

### Stage 3: Storage Destinations & Security Keystores
Set up local directory vaults or AWS S3 cloud buckets:
```bash
# Add a local off-site directory
dbvault storage add --type local --name local-vault --path /mnt/secure_backups

# Add an AWS S3 bucket destination
dbvault storage add --type s3 --name aws-vault --bucket my-company-backups --region us-east-1 --access-key AKIA... --secret-key wJalr...

# Set default storage destination
dbvault storage set-default aws-vault

# Test connectivity to a storage destination
dbvault storage test aws-vault

# Inspect stored 256-bit AES cryptographic keys (auto-generated on encrypted backups)
dbvault key list
```

### Stage 4: Executing Database Backups
Trigger backups with streaming compression, AES-256-GCM encryption, and custom tables:
```bash
# Fast compressed full backup
dbvault backup --type full --compress

# Bank-grade encrypted backup uploaded to AWS S3
dbvault backup --storage aws-vault --compress --encrypt

# Backup specific tables only
dbvault backup --tables users,orders,transactions

# Non-blocking asynchronous backup queued via BullMQ
dbvault backup --async
```

### Stage 5: Scheduling & Multi-Channel Alerts
Automate recurring backup policies with cron expressions and connect alert integrations:
```bash
# Configure Slack notifications
dbvault notification slack configure --webhook https://hooks.slack.com/services/T00/B00/X00
dbvault notification slack test

# Configure SMTP Email notifications
dbvault notification email configure --smtp-host smtp.gmail.com --smtp-port 587 --smtp-user alerts@myorg.com --smtp-password "app-pwd" --from alerts@myorg.com --to devops@myorg.com
dbvault notification email test

# Schedule a daily backup at 2:00 AM with Slack + Email alerts
dbvault schedule --cron "0 2 * * *" --name "daily-production-backup" --storage s3 --retention 30 --notify slack,email

# Inspect all active automated backup schedules
dbvault schedule:list
```

### Stage 6: Telemetry, Logs & Monitoring
Inspect historical backups and launch the companion web dashboard:
```bash
# List all successful historical backups with full restore IDs
dbvault list --status success --limit 20

# Launch the companion React + Vite telemetry web dashboard
dbvault dashboard
```

### Stage 7: Disaster Recovery & Atomic Restoration
Restore database from disaster with full validation, dry runs, and safety prompts:
```bash
# 1. Perform a non-destructive dry-run first
dbvault restore --id <BACKUP_ID> --dry-run

# 2. Execute full restore (automatically retrieves encryption keys and validates SHA-256 checksums)
dbvault restore --id <BACKUP_ID>

# 3. Restore with table overwrite (drops existing tables before restoring data)
dbvault restore --id <BACKUP_ID> --drop-existing

# 4. Restore directly from a raw or encrypted local file
dbvault restore --file ./backups/production_dump.sql.gz.enc --key <64-HEX-KEY>
```

---

## ⚡ Zero-Disk Streaming Backup & Recovery Pipeline

DBVault executes backup operations using a Unix-pipe streaming architecture with **zero intermediate disk overhead**:

| Phase | Pipeline Step | Technology / Mechanism | Security & Integrity |
| :---: | :--- | :--- | :--- |
| **1** | **Native Dump Stream** | Zero-disk stream (`pg_dump`, `mysqldump`, `mongodump`, SQLite WAL) | Credential-scrubbed parameters |
| **2** | **In-Flight Compression** | Native Gzip compression stream directly piped in memory | Optimal bandwidth & storage footprint |
| **3** | **AES-256-GCM Encryption** | Bank-grade authenticated symmetric cipher | Dynamic IV + 128-bit authentication tag |
| **4** | **Cloud & Local Storage** | Multipart chunked streaming upload to AWS S3 or Local Vault | Zero residual unencrypted temp files |
| **5** | **Atomic Metadata Store** | Dedicated SQLite WAL metadata service via Prisma (`:3005`) | Bit-for-bit SHA-256 checksum recorded |
| **6** | **Disaster Recovery** | SHA-256 validation ➔ authenticated decryption ➔ stream apply | Bit-for-bit verified restoration |

---

## 💻 Complete CLI Command Reference

Below is the comprehensive reference for all commands and options in **DBVault**.

### 1. `dbvault init`
Interactive step-by-step terminal wizard powered by `@clack/prompts` to onboard a new environment, configure database credentials, default storage, and encryption keys.
```bash
dbvault init
```

### 2. `dbvault doctor`
Audits environment dependencies (Node.js, Docker, Compose), port health, Redis broker, background microservices, metadata SQLite database, and keystore state.
```bash
dbvault doctor
```

### 3. Production Container Lifecycle: `start`, `status`, `stop`, `restart`, `logs`
Manage the unified production container (`rithish2006/dbvault:1.0.0`) directly from the host CLI:
- **`dbvault start`** — Launches the background container and waits for the API gateway and workers to reach healthy status.
- **`dbvault status`** — Displays health metrics for the container, uptime, port bindings, and internal microservices.
- **`dbvault stop`** — Gracefully terminates container execution while safely preserving all backup volumes and SQLite metadata.
- **`dbvault restart`** — Performs a graceful restart cycle and verifies health readiness.
- **`dbvault logs [--tail <lines>] [--follow]`** — Streams real-time aggregated container telemetry directly to stdout.

```bash
dbvault start
dbvault status
dbvault logs --tail 50
dbvault stop
```

*(Alternatively, `dbvault infra <start|status|stop|restart|logs>` is supported as an advanced alias).*

### 4. `dbvault connect`
Test connection to target database and save active configuration to `config.json`.
- **Options**:
  - `-t, --type <type>` *(required)*: `postgresql`, `mysql`, `mongodb`, or `sqlite`
  - `-H, --host <host>`: Database host *(default: localhost)*
  - `-p, --port <port>`: Port number *(default: engine standard)*
  - `-u, --user <username>`: Database username
  - `-P, --password <password>`: Database password
  - `-d, --database <name>`: Target database name *(required for non-SQLite)*
  - `--ssl`: Enable SSL encryption for connection
```bash
dbvault connect --type postgresql --host 127.0.0.1 --port 5432 --user postgres --password secret --database appdb --ssl
```

### 5. `dbvault backup`
Trigger a database backup via the decoupled application use case and worker mesh.
- **Options**:
  - `-t, --type <type>`: Backup type: `full` or `incremental` *(default: full)*
  - `--incremental`: Alias to trigger incremental backup
  - `-c, --compress`: Stream compress backup archive using Gzip
  - `-e, --encrypt`: Encrypt backup archive using AES-256-GCM
  - `--key <key>`: 64-hexadecimal custom encryption key *(auto-generated if omitted)*
  - `--no-store-key`: Do not save generated encryption key in local keystore
  - `-s, --storage <name>`: Destination storage location name *(default: active default)*
  - `-o, --output <dir>`: Local destination directory path
  - `-n, --name <name>`: Custom base name for backup artifact
  - `--tables <tables>`: Comma-separated list of tables to include
  - `--exclude-tables <tables>`: Comma-separated list of tables to skip
  - `--async`: Submit job to BullMQ queue and return immediately
```bash
# Full backup with compression and AES-256-GCM encryption
dbvault backup --compress --encrypt

# Backup specific tables to S3 asynchronously
dbvault backup --tables users,orders --storage s3 --async
```

### 6. `dbvault list`
List historical backups recorded in database metadata with full untruncated IDs.
- **Options**:
  - `-d, --database <name>`: Filter by database name
  - `-t, --type <type>`: Filter by type (`full`, `incremental`)
  - `-l, --limit <number>`: Maximum records to show *(default: 20)*
  - `--status <status>`: Filter by status (`success`, `failed`, `running`) *(default: success)*
  - `--full-id`: Show untruncated backup UUIDs *(default: true)*
```bash
dbvault list --status success --limit 10
```

### 7. `dbvault restore`
Restore a database from a backup record or local file using the resilient `RestoreUseCase` pipeline.
- **Options**:
  - `-i, --id <id>`: Full backup ID (UUID from `dbvault list`)
  - `-f, --file <path>`: Local backup file path to restore from
  - `-t, --tables <tables>`: Comma-separated tables to restore
  - `--drop-existing`: Clean target database tables before restoring
  - `--dry-run`: Validate checksums, decrypt, and decompress without executing restore
  - `--force`: Force table overwrite without interactive confirmation
  - `--skip-checksum`: Bypass SHA-256 checksum integrity verification
  - `--key <key>`: 64-hexadecimal character AES decryption key (if not in keystore)
```bash
# Dry run verification
dbvault restore --id b8a7d123-4567-89ab-cdef-0123456789ab --dry-run

# Full restore with drop-existing
dbvault restore --id b8a7d123-4567-89ab-cdef-0123456789ab --drop-existing
```

### 8. `dbvault pitr`
PostgreSQL Continuous Archiving and Point-In-Time Recovery.
- **Subcommands**:
  - `setup [--auto-configure] [--storage <name>]` — Inspect or auto-configure `wal_level` and `archive_command`.
  - `status` — View active WAL archiving rates and recoverable timeline boundaries.
  - `backup` — Create a physical base backup using `pg_basebackup`.
  - `restore --time <ISO-timestamp> [--target <dir>]` — Restore cluster to an exact past second.
  - `list` — List all physical base backups and archived WAL segments.
```bash
dbvault pitr setup --auto-configure
dbvault pitr status
dbvault pitr backup
dbvault pitr restore --time "2026-09-09T09:30:00Z"
```

### 9. `dbvault storage`
Manage local and cloud storage repositories.
- **Subcommands**:
  - `add` — Add storage location.
    - `-t, --type <local|s3>` *(required)*
    - `-n, --name <name>` *(required)*
    - `-p, --path <path>` *(for local)*
    - `-b, --bucket <bucket>` *(for S3)*
    - `-r, --region <region>` *(for S3)*
    - `--access-key <key>`, `--secret-key <key>`, `--prefix <prefix>`
  - `list` — List configured storage locations.
  - `show <name>` — Inspect details of a specific storage location.
  - `set-default <name>` — Set designated default storage location.
  - `remove <name>` — Remove a storage location.
  - `test <name>` — Test read/write connectivity to storage location.
```bash
dbvault storage add --type s3 --name cloud-s3 --bucket corp-backups --region us-east-1 --access-key AKIA... --secret-key ...
dbvault storage test cloud-s3
dbvault storage set-default cloud-s3
```

### 10. `dbvault key`
Manage local AES-256 encryption keys in the secure local keystore.
- **Subcommands**:
  - `list` — View all local encryption keys (masked for safety).
  - `show -i <backupId>` — Display details for a specific stored encryption key.
  - `export <path>` — Export keystore to a password-protected JSON file for disaster recovery.
  - `import -p <password> <path>` — Import a previously exported keystore.
  - `delete -i <backupId>` — Delete a stored encryption key.
```bash
dbvault key list
dbvault key show -i <backupId>
dbvault key export ~/backup-keys-export.json
```

### 11. `dbvault schedule`
Create recurring backup cron schedules managed by the background scheduler daemon.
- **Options**:
  - `-c, --cron <expression>` *(required)*: 5-segment cron string (e.g. `"0 2 * * *"`)
  - `-t, --type <type>`: `full` or `incremental` *(default: full)*
  - `-n, --name <name>`: Unique identifier name for schedule
  - `--storage <type>`: Target storage (`local`, `s3`) *(default: local)*
  - `--retention <days>`: Retention period in days *(default: 30)*
  - `--notify <providers>`: Comma-separated alert channels (`email`, `slack`)
```bash
dbvault schedule --cron "0 2 * * *" --name "nightly-backup" --storage s3 --notify slack,email
```

### 12. `dbvault schedule:list`
List all active automated backup cron schedules, including next run projections and notification statuses.
```bash
dbvault schedule:list
```

### 13. `dbvault notification`
Configure and test alert dispatchers for backup completions and failures.
- **Subcommands**:
  - `email configure` — Setup SMTP transport (`--smtp-host`, `--smtp-port`, `--smtp-user`, `--smtp-password`, `--from`, `--to`).
  - `email test` — Send a test email alert.
  - `slack configure` — Setup Slack Incoming Webhook (`--webhook <url>`).
  - `slack test` — Send a test message to the configured Slack channel.
  - `status` — View current status of notification channels.
```bash
dbvault notification slack configure --webhook https://hooks.slack.com/services/...
dbvault notification slack test
dbvault notification status
```

### 14. `dbvault dashboard`
Launch the companion React + Vite real-time monitoring dashboard in your browser.
- **Options**:
  - `-p, --port <port>`: Port to open dashboard on *(default: 5173 or 3000)*
  - `--url <url>`: Connect to remote dashboard gateway URL
```bash
dbvault dashboard
```

### 15. `dbvault config`
Inspect and validate CLI runtime configuration.
- **Subcommands**:
  - `check` — Validate `./config.json`, client identity, and service health against runtime schemas.
```bash
dbvault config check
```

---

## ⏱️ PostgreSQL Point-In-Time Recovery (PITR)

**DBVault** provides native Point-in-Time Recovery for PostgreSQL using continuous Write-Ahead Log (WAL) archiving and physical base snapshots:

* **Continuous WAL Archiving**: Every completed 16MB WAL segment is archived offsite in real time via PostgreSQL's `archive_command`.
* **Physical Base Backups**: Periodic full cluster snapshots captured via `pg_basebackup`.
* **Precision Recovery Target**: Replays WAL segments up to the exact requested second (`recovery_target_time`), allowing complete restoration to the moment right before an accidental table drop or disaster.

```bash
# 1. Verify and auto-configure PostgreSQL WAL archiving
dbvault pitr setup --auto-configure

# 2. Inspect WAL archiving status and recovery boundaries
dbvault pitr status

# 3. Create a physical base backup via pg_basebackup
dbvault pitr backup

# 4. Restore the cluster to an exact target second before an incident
dbvault pitr restore --time "2026-09-09T09:30:00Z" --target "/var/lib/postgresql/restored"
```

---

## 📑 OpenAPI & Swagger Documentation

The API Gateway hosts interactive **Swagger UI** documentation and raw OpenAPI 3.0 JSON specifications covering all microservice endpoints:

* **Interactive Swagger UI**: [http://localhost:3000/api-docs](http://localhost:3000/api-docs)
* **OpenAPI 3.0 Spec (JSON)**: [http://localhost:3000/api-docs/json](http://localhost:3000/api-docs/json)

| Method | HTTP Endpoint | Description |
| :---: | :--- | :--- |
| `POST` | `/api/backup` | Trigger an asynchronous database backup job |
| `GET` | `/api/backup/:id/status` | Poll real-time backup job status, progress, and logs |
| `POST` | `/api/restore` | Trigger an atomic disaster recovery restoration workflow |
| `GET` | `/api/dashboard/stats` | Retrieve 24h reliability metrics, queue load, and success rates |
| `GET` | `/api/dashboard/logs` | Stream worker execution logs with severity filtering |
| `POST` | `/api/storage/upload` | Upload local backup artifact to configured cloud storage |
| `POST` | `/api/notifications/test` | Dispatch test alert verification to Slack or SMTP Email |
| `GET` | `/health` | Ingress gateway and subsystem health probe |

---

## 🐳 Production Container Runtime

DBVault is packaged as a hardened, all-in-one Alpine container running under the dedicated non-root **`dbvault`** user (`UID:GID 10001:10001`). Orchestrated via [`docker-compose.yml`](https://github.com/rithishcodespace/db-backup-cli/blob/main/docker-compose.yml), it isolates all background workers, database drivers, and the Redis broker behind a single external port.

### Port & Networking Model

| Service | Port | Exposure | Description |
| :--- | :---: | :---: | :--- |
| **API Gateway & Dashboard** | `3000` | **Public (Host Bound)** | Express API, React Web Dashboard, and Swagger UI |
| **Redis 7 Broker** | `6379` | **Internal Loopback** | In-memory message broker & BullMQ queue transport |
| **Backup Orchestrator** | `3001` | **Internal Loopback** | BullMQ job queue manager and coordinator |
| **Metadata Service** | `3005` | **Internal Loopback** | Sole owner of SQLite WAL metadata store |
| **PostgreSQL Engine** | `3010` | **Internal Loopback** | `pg_dump`, `pg_basebackup`, and WAL archiver |
| **MySQL Engine** | `3011` | **Internal Loopback** | `mysqldump` and `mysqlbinlog` incremental |
| **MongoDB Engine** | `3012` | **Internal Loopback** | `mongodump` and `mongorestore` streaming |
| **SQLite Engine** | `3013` | **Internal Loopback** | SQLite WAL snapshot and restore engine |
| **Scheduler Service** | `3020` | **Internal Loopback** | Cron-based automated execution daemon |
| **Storage Service** | `3030` | **Internal Loopback** | Local disk and AWS S3 storage provider |
| **Notification Service** | `3040` | **Internal Loopback** | Slack Webhook and Nodemailer SMTP dispatcher |

```bash
# Manage via CLI (Recommended)
dbvault start          # Start container and await service readiness
dbvault status         # Inspect container health and uptime
dbvault logs --follow  # Stream live container telemetry
dbvault stop           # Gracefully stop container (preserves volume data)

# Or manage directly with Docker Compose
docker compose up -d
docker compose ps
docker compose logs -f
docker compose down
```

---

## 🔒 Security & Verification

* **Zero Credential Leaks**: Custom Winston logging pipeline automatically scrubs passwords, API keys, S3 secrets, and connection URIs from stdout and log files.
* **Deterministic Cryptography**: Unique Initialization Vectors (IVs) and 128-bit authentication tags generated per backup to safeguard against ciphertext tampering.
* **Bit-for-Bit Validation**: Mandatory SHA-256 integrity verification before any database restore is executed.
* **Extensive Test Coverage**: 120 deterministic unit tests covering core domain use cases, database adapters, security redaction, and CLI presentation commands.

---

## 🤝 Contributing

Contributions are welcome! Please check out [CONTRIBUTING.md](https://github.com/rithishcodespace/db-backup-cli/blob/main/CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](https://github.com/rithishcodespace/db-backup-cli/blob/main/CODE_OF_CONDUCT.md) before submitting pull requests.

1. Fork the Project
2. Create your Feature Branch (`git checkout -b feature/AmazingFeature`)
3. Commit your Changes (`git commit -m 'feat: add AmazingFeature'`)
4. Push to the Branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

---

## 📄 License

This project is licensed under the MIT License. See the [LICENSE](https://github.com/rithishcodespace/db-backup-cli/blob/main/LICENSE) file for details.

