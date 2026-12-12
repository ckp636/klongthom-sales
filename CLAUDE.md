# CLAUDE.md
This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Files
| Path | What it is |
|---|---|
| `app.html` | The app (staff mobile screens + admin dashboard), served by Vercel and opened from LINE (LIFF) |
| `index.html` | Landing page + user guide (static example screens, no iframe) |
| `support.js` | Claude Design runtime used by `app.html` — generated, do not edit |
| `api/index.py` | Vercel entry point: exports the native FastAPI ASGI app |
| `vercel.json` | Routes `/api/*` to Python; explicitly builds only the three public static assets; schedules daily photo cleanup |
| `backend/` | FastAPI + SQLAlchemy API and SQL scripts (see Backend) |
| `docs/requirements.md` | Objectives, users, login rights, features and business rules (Thai). **Update it in the same change whenever behaviour changes.** |
| `docs/database-design.md` | Database design and rationale |
| `_work/` | Local scratch for processing, experiments and ad-hoc tests — git-ignored and not deployed |

## How to run the frontend
Serve the repo root with any static server and open `app.html`:
```
npx serve .
# or
python -m http.server 8080
```
On `localhost`/`127.0.0.1` the API uses the same hostname on port 8000 (`API_BASE`); production uses the same origin. Keep local hostnames consistent for cookie sessions.

## Frontend architecture (`app.html`)
A **Claude Design** single-file component: the HTML template and the `<script type="text/x-dc" data-dc-script>` block (a `class Component extends DCLogic`) live together.
- `state` — reactive state (mutate via `this.setState(...)`)
- `renderVals()` — returns the flat object of every value the template can reference; add a key here before using it in the template
- Event handlers are class arrow functions
- Template directives: `<sc-if value="{{expr}}">`, `<sc-for list="{{arr}}" as="item" hint-placeholder-count="N">`; `{{expr}}` interpolation; inline styles are full CSS strings from `renderVals()`

**Two top-level modes** (`state.mode`):
- `staff` — mobile screens `scan → login → form → history → historyDetail`. The store comes from a scanned QR (`?shop=<code>&sig=<sig>`; LINE's scanner in LIFF, camera + jsQR in a browser)
- `admin` — dashboard with date filter, summary cards, charts and list / by-employee / by-store tables, plus store management. Shown only when `isAdminUser`

**Login:** LIFF ID tokens go to `POST /api/auth/login` for server-side LINE verification. An eight-hour HttpOnly cookie session is restored through `/api/auth/me`. Local dev login uses real database users; it is disabled on Vercel and never falls back to mocks.

**Data:** all screens and management actions use the API. `state.allHistory` / `state.submissionsToday` hold adapted API responses, not fixtures. Derived views remain in `renderVals()`; personnel are identified by ID, never display name.

**Login rights** (see `docs/requirements.md`): LINE, QR scan then LINE, or training username/password. After login the form opens at the QR's store, else the person's latest-report store (`lastStore` in the login response) when they reported there within `RECENT_STORE_NO_QR_DAYS` (7; `lastStoreNoQr`, any device, submit needs no QR: `storeVia "last_store"`), this device has its QR signature (`localStorage kt.qrSigs`), or manual pick is on. Accounts unused for `LOGIN_INACTIVE_DAYS` (90) are suspended at their next login. A first LINE login with a valid store QR creates a staff account (home store = that store); without one it is refused. Staff only ever get their own reports from every endpoint (tested in `test_staff_only_ever_see_their_own_records` and the e2e isolation test).

### DEV_MODE
`DEV_MODE` is true only on `localhost`/`127.0.0.1`. It shows server-gated dev login tools and skips LIFF. URL parameters cannot grant admin rights.

---

## Backend
> Full schema rationale: `docs/database-design.md`.

### Stack
- Python 3.12 · FastAPI · SQLAlchemy 2.x (**sync**) · pymssql · Pydantic v2 · deployed on Vercel via native ASGI
- DB: **Azure SQL** `cs-azure.database.windows.net`, database `klongthom-sales` (serverless — first connect after idle fails with 40613 while it resumes; `database.py` retries)
- pymssql needs `DB_TDS_VERSION=7.4` for Azure SQL

### Run locally
```
pip install -r requirements.txt
cd backend
cp .env.example .env   # fill in credentials/secrets; .env is git-ignored
uvicorn app.main:app --reload
```
Settings (`app/core/config.py`): see `.env.example` for database, LINE channel, session/QR/scheduler secrets, explicit CORS origins, photo limits and retention. Use `SESSION_COOKIE_SECURE=false` only on local HTTP. Root `requirements.txt` pins deployment dependencies; regenerate from `backend/requirements.txt` using the command in its header.

### Project Structure (backend)
```
backend/
  app/
    models/         # SQLAlchemy ORM models
    schemas/        # Pydantic request/response schemas
    routers/        # FastAPI routers
    services/       # log_service (audit), security (password hash, QR HMAC)
    repositories/   # DB query layer
    core/
      config.py     # Settings (pydantic-settings, reads backend/.env)
      database.py   # Engine, Session, get_db
  database/sql/
    01_schema.sql         # build tables on an empty DB (refuses to run if tables exist)
    02_sample_data.sql    # sample data, empty schema only
    03_sample_expense.sql # sample expenses
    04_transaction_numbers.sql # sequence + longer transaction number
    05_photo_storage.sql  # SQL image bytes + expiry
    07_line_display_name.sql # p7LineName, refreshed at each LINE login
    08_first_login.sql    # p7FirstLogin, backfilled from audit logins
  seed.py                 # runs 01 through 05, 07 and 08 against an empty DB only
```
Schema changes are plain SQL scripts (no migration tool). Add a new numbered script for each change and apply it to Azure by hand.

### DB Naming Convention
Column = **[entity][mod][Column]** camelCase — prefix บอก origin ตาราง

| Prefix | Table | ตัวอย่าง |
|--------|-------|---------|
| `s7` | mod7$_Store | s7Sid, s7Code, s7QrVer |
| `p7` | mod7$_Personnel | p7PID, p7Sid, p7LineUID, p7Role |
| `t1` | mod1$_Transaction | t1TID, t1Sid, t1Pid, t1Date, t1Shift |
| `f1` | mod1$_TxnFile | f1FID, f1TID, f1Path, f1MimeType |
| `l9` | mod9$_Logging | l9LID, l9Page, l9Component, l9SessionID |

### Table Names — contain `$`, always quote in raw SQL
```sql
[mod7$_Store], [mod7$_Personnel], [mod1$_Transaction], [mod1$_TxnFile], [mod9$_Logging]
```
In SQLAlchemy: `__tablename__ = quoted_name("mod7$_Store", True)`

### Relationships
```
mod7$_Store (s7Sid)
  ├─ 1:N  mod7$_Personnel   p7Sid → s7Sid   (optional home store)
  └─ 1:N  mod1$_Transaction t1Sid → s7Sid

mod7$_Personnel (p7PID)
  ├─ 1:N  mod1$_Transaction t1Pid / t1VerifiedBy / t1VoidBy → p7PID
  └─ 1:N  mod1$_TxnFile     f1Pid → p7PID

mod1$_Transaction (t1TID)
  └─ 1:N  mod1$_TxnFile     f1TID → t1TID  (ON DELETE CASCADE)

mod9$_Logging — no FKs; l9Pid, l9Sid, l9RefTable + l9RefID are soft references
```

### Key Columns
- One `mod1$_Transaction` row = one **shift report** (staff · store · business date · shift)
- `t1Shift` 'morning','afternoon','evening' = เช้า / เย็น / ค่ำ
- `t1Cash`, `t1Transfer`, `t1Expense` DECIMAL(12,2) ≥ 0; `t1Total` = computed net (cash + transfer − expense) — ห้ามใช้ FLOAT สำหรับเงิน
- `t1Status` 'submitted' → 'verified' (admin), or 'void' (needs t1VoidBy/At/Reason). Amounts are never edited: void + resubmit
- Filtered unique index `uq_t1Slot` (t1Sid, t1Date, t1Shift, t1Pid) WHERE status <> 'void' blocks double submits
- `t1Date` = Bangkok business date (DATE); all `*CreatedAt/*UpdatedAt` are UTC
- `p7LineUID` = LINE userId (login; real ones are `U` + 32 hex, sample/training ones are not); `p7LineName` = LINE display name from the last LINE login, shown to admins beside the admin-set system name `p7FName`/`p7LName`; `p7User`/`p7PwdHash` optional (scrypt via `services/security.py`)
- `f1Path` is a logical `sql/<uuid>` key. Photo bytes are in deferred `f1Content VARBINARY(MAX)`; never load/serialize bytes in metadata lists. Apply migration 05 first.
- `l9OldVal`/`l9NewVal` must be JSON (pass dicts to `LogCreate`); mod9$_Logging is append-only — a trigger rejects UPDATE/DELETE

### Coding Rules
- Use `Database`, `CurrentPerson`, and `AdminPerson` dependency aliases from `auth_service`; the database dependency has function scope so commit failures cannot return success. Use `db.begin_nested()` for expected IntegrityError.
- Boolean filters: `col == True` (not `.is_(True)` — renders `IS 1`, invalid on SQL Server)
- Log table has a trigger → `implicit_returning=False` on the model (SQL Server forbids OUTPUT without INTO)
- ไม่ expose `p7PwdHash` ใน response schema ใดๆ
- ใช้ `from decimal import Decimal` ไม่ใช้ float สำหรับเงิน
- ทุก action ที่ admin/staff ทำต้อง write ลง mod9$_Logging (`log_service.write(db, LogCreate(...), request)`)

### API (prefix `/api`)
- `POST /auth/login` {id_token, storeCode?, qrSig?} — an unknown LINE user with a valid store QR is created as staff (`registered: true`) · `GET /auth/me` · `POST /auth/logout` · `POST /auth/login-dev` {role | p7PID} (local DEV only)
- `GET /transactions` (sid, pid, date_from, date_to, status, include_void) → history / admin tables
- `GET /transactions/summary?group_by=store|employee|date` → admin totals
- `POST /transactions` {storeCode, qrSig, t1Date, t1Shift, t1Cash, t1Transfer, t1Expense, t1Note} → authenticated actor comes from session. 201 new; 200 with the saved report when the same person repeats the same slot with identical amounts and note (a retry after a lost reply, audited as `create_retry`); 409 when they differ
- `PATCH /transactions/{id}` (note only) · `POST /transactions/{id}/void` · `POST /transactions/{id}/verify`
- `GET /transactions/{id}/files` → metadata · `POST` multipart `file` → SQL photo bytes · `GET /transactions/{id}/files/{fid}/content` → authorized image
- `GET|POST|PATCH /stores` · `GET /stores/{id}/qr` · `POST /stores/{id}/qr/rotate`
- `GET|POST|PATCH /personnel`

### Validation and operations
- Run `python -m unittest discover -s tests -p 'test_*.py' -v` and `node --test tests/frontend.test.cjs` from the root. Tests use isolated data, never Azure credentials.
- End-to-end (real Chrome → real API → in-memory DB, never Azure): once `cd tests && npm install`, then `node --test --test-concurrency=1 tests/e2e/app.e2e.cjs`. It starts `tests/e2e/server.py` itself (port 8180, production mode with LIFF stubbed), walks staff and admin success/failure paths, and audits every screen for UX (sideways scroll, tap targets ≥ 32px, inputs ≥ 16px, money inputs `inputmode=decimal`). Screenshots + `ux-report.json` land in `tests/e2e/screenshots/` (git-ignored). Run it, and look at the screenshots, before handing over any UI change.
- Photos: JPEG/PNG/WebP, 2 MB maximum; browser targets 500 KB. Retain bytes 365 days; authenticated daily cleanup purges bytes but preserves metadata/reports/audits.
- Existing databases need scripts 04, 05, 07 and 08, not reseeding. Deployment settings, storage capacity and the separate live acceptance gate are in `docs/database-design.md`.
