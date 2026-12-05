"""API performance against the REAL database in backend/.env (in-process, no HTTP hop).

    .venv/Scripts/python tests/perf/api_perf.py            # 5 runs per endpoint
    .venv/Scripts/python tests/perf/api_perf.py --runs 10

For every endpoint: median / max time, SQL statements + commits per request (each
is one round trip to the database) and response size. Needs PASSWORD_LOGIN_ENABLED
and the demo accounts. Writes are cleaned up: the report it submits is voided, the
note/name/status it patches are set back to their old values. Never rotates QR codes.
"""
import argparse
import io
import statistics
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
import os  # noqa: E402

os.chdir(ROOT / "backend")  # settings read backend/.env

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402
from sqlalchemy import event  # noqa: E402

from app.core.config import settings  # noqa: E402
from app.core.database import engine  # noqa: E402
from app.main import app  # noqa: E402

ORIGIN = next((o for o in settings.CORS_ORIGINS if "localhost" in o), settings.CORS_ORIGINS[0])
PASSWORD = os.getenv("DEMO_PASSWORD", "demo1234")
TODAY = (datetime.now(timezone.utc) + timedelta(hours=7)).date().isoformat()

stats = {"sql": 0, "commit": 0}
event.listen(engine, "before_cursor_execute", lambda *a, **k: stats.__setitem__("sql", stats["sql"] + 1))
event.listen(engine, "commit", lambda *a, **k: stats.__setitem__("commit", stats["commit"] + 1))

rows = []


def measure(label, client, method, url, runs, expect=(200,), **kwargs):
    times, sqls, commits, size, status = [], [], [], 0, None
    for _ in range(runs):
        stats.update(sql=0, commit=0)
        t = time.perf_counter()
        r = client.request(method, url, **kwargs)
        times.append((time.perf_counter() - t) * 1000)
        sqls.append(stats["sql"])
        commits.append(stats["commit"])
        size, status = len(r.content), r.status_code
        assert status in expect, f"{label}: HTTP {status} {r.text[:200]}"
    rows.append((label, statistics.median(times), max(times), statistics.median(sqls), statistics.median(commits), size))
    return r


def login(user):
    c = TestClient(app, base_url="http://localhost:8000", headers={"Origin": ORIGIN})
    r = c.post("/api/auth/login-password", json={"username": user, "password": PASSWORD})
    assert r.status_code == 200, f"login {user}: {r.status_code} {r.text[:200]}"
    return c


def jpeg_bytes():
    buf = io.BytesIO()
    Image.new("RGB", (1200, 900), "#c8e6d8").save(buf, "JPEG", quality=80)
    return buf.getvalue()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=5)
    n = ap.parse_args().runs
    assert settings.PASSWORD_LOGIN_ENABLED, "set PASSWORD_LOGIN_ENABLED=true in backend/.env"

    anon = TestClient(app, base_url="http://localhost:8000", headers={"Origin": ORIGIN})
    measure("GET  /health (no DB)", anon, "GET", "/api/health", n)
    measure("GET  /auth/options (no DB)", anon, "GET", "/api/auth/options", n)
    measure("GET  /auth/me (anonymous)", anon, "GET", "/api/auth/me", n, expect=(401,))
    measure("POST /auth/login-password (wrong)", anon, "POST", "/api/auth/login-password", n, expect=(401,),
            json={"username": "staff01", "password": "wrong"})
    measure("POST /auth/login-password", anon, "POST", "/api/auth/login-password", n,
            json={"username": "staff01", "password": PASSWORD})

    staff, admin = login("staff01"), login("admin01")
    measure("GET  /auth/me", staff, "GET", "/api/auth/me", n)
    measure("GET  /transactions (staff, all)", staff, "GET", "/api/transactions/", n)
    measure("GET  /transactions (admin, all)", admin, "GET", "/api/transactions/", n)
    measure("GET  /transactions (admin, today)", admin, "GET", f"/api/transactions/?date_from={TODAY}&date_to={TODAY}", n)
    month = TODAY[:8] + "01"
    measure("GET  /transactions (admin, month)", admin, "GET", f"/api/transactions/?date_from={month}&date_to={TODAY}", n)
    for g in ("store", "employee", "date"):
        measure(f"GET  /transactions/summary?{g}", admin, "GET", f"/api/transactions/summary?group_by={g}", n)
    measure("GET  /stores (staff)", staff, "GET", "/api/stores/", n)
    stores = measure("GET  /stores (admin)", admin, "GET", "/api/stores/", n).json()
    people = measure("GET  /personnel (admin)", admin, "GET", "/api/personnel/", n).json()
    sid = next(s["s7Sid"] for s in stores if s["s7Code"] == "X8")
    measure("GET  /stores/{id}", admin, "GET", f"/api/stores/{sid}", n)
    if settings.QR_HMAC_SECRET:
        measure("GET  /stores/{id}/qr", admin, "GET", f"/api/stores/{sid}/qr", n)
    pid11 = next(p["p7PID"] for p in people if p.get("p7User") == "staff11")
    measure("GET  /personnel/{id}", admin, "GET", f"/api/personnel/{pid11}", n)

    # ── writes (cleaned up) ──
    for t in admin.get(f"/api/transactions/?date_from={TODAY}&date_to={TODAY}").json():
        if t["storeCode"] == "A1" and t["t1Shift"] == "morning" and t["employeeName"] == "สตาฟ หนึ่ง":
            admin.post(f"/api/transactions/{t['t1TID']}/void", json={"reason": "ล้างข้อมูลเทส perf"})
    body = {"storeCode": "A1", "qrSig": None, "t1Date": TODAY, "t1Shift": "morning",
            "t1Cash": "1000.00", "t1Transfer": "200.00", "t1Expense": "0", "t1Note": "perf test"}
    txn = measure("POST /transactions (submit)", staff, "POST", "/api/transactions/", 1, expect=(201,), json=body).json()
    tid = txn["t1TID"]
    measure("POST /transactions (duplicate)", staff, "POST", "/api/transactions/", n, expect=(409,), json=body)
    measure("GET  /transactions/{id}", staff, "GET", f"/api/transactions/{tid}", n)
    measure("PATCH /transactions/{id} (note)", staff, "PATCH", f"/api/transactions/{tid}", n, json={"t1Note": "perf test"})
    photo = measure("POST /transactions/{id}/files (photo)", staff, "POST", f"/api/transactions/{tid}/files", 1,
                    expect=(201,), files={"file": ("perf.jpg", jpeg_bytes(), "image/jpeg")}).json()
    measure("GET  /transactions/{id}/files", staff, "GET", f"/api/transactions/{tid}/files", n)
    measure("GET  /files/{fid}/content (image)", staff, "GET", f"/api/transactions/{tid}/files/{photo['f1FID']}/content", n)
    measure("POST /transactions/{id}/verify", admin, "POST", f"/api/transactions/{tid}/verify", 1)
    measure("POST /transactions/{id}/void", admin, "POST", f"/api/transactions/{tid}/void", 1,
            json={"reason": "perf test cleanup"})
    st = admin.get(f"/api/stores/{sid}").json()
    measure("PATCH /stores/{id} (same name)", admin, "PATCH", f"/api/stores/{sid}", n, json={"s7Name": st["s7Name"]})
    measure("PATCH /personnel/{id} (same status)", admin, "PATCH", f"/api/personnel/{pid11}", n, json={"p7Status": True})
    measure("POST /auth/logout", login("staff02"), "POST", "/api/auth/logout", 1, expect=(204,))

    w = max(len(r[0]) for r in rows)
    print(f"\n{'endpoint'.ljust(w)}  median     max   SQL  commits     size")
    for label, med, mx, sql, com, size in rows:
        flag = "  ← slow" if med > 1500 else ""
        print(f"{label.ljust(w)}  {med:6.0f}  {mx:6.0f}  {sql:4.0f}  {com:7.0f}  {size/1024:6.1f}K{flag}")
    print(f"\nruns per endpoint: {n} · database: {settings.DB_HOST} · times in ms (in-process, no HTTP hop)")


if __name__ == "__main__":
    main()
