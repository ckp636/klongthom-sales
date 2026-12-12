import logging
import threading
import time
from typing import Generator

import pymssql
from sqlalchemy import create_engine, event, exc
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import settings

# Azure SQL serverless pauses when idle; the first login after that fails with
# 40613 ("database not currently available") for up to a minute while it resumes.
_RESUME_ERROR = "40613"
_RESUME_RETRIES = 6
_RESUME_WAIT_S = 10


def _create_conn():
    for attempt in range(_RESUME_RETRIES + 1):
        try:
            return pymssql.connect(
                server=settings.DB_HOST,
                port=settings.DB_PORT,
                user=settings.DB_USER,
                password=settings.DB_PASSWORD,
                database=settings.DB_NAME,
                tds_version=settings.DB_TDS_VERSION,
                charset="UTF-8",
                login_timeout=30,
                timeout=settings.DB_QUERY_TIMEOUT,
            )
        except pymssql.OperationalError as e:
            if _RESUME_ERROR not in str(e) or attempt == _RESUME_RETRIES:
                raise
            time.sleep(_RESUME_WAIT_S)


engine = create_engine(
    "mssql+pymssql://",
    creator=_create_conn,
    echo=False,
    # Every round trip to Azure costs ~100-250 ms, so avoid the per-request extras:
    # - no pre-ping on every checkout: _ping_if_idle below only pings a connection
    #   that sat unused long enough to have been dropped (serverless pause, idle timeout)
    # - no rollback on return: get_db() always commits or rolls back before close()
    pool_pre_ping=False,
    pool_reset_on_return=None,
    pool_recycle=1800,
    pool_size=5,
    max_overflow=10,
)

_IDLE_PING_S = 60


@event.listens_for(engine, "checkin")
def _mark_idle(dbapi_conn, record):
    record.info["idle_since"] = time.monotonic()


@event.listens_for(engine, "checkout")
def _ping_if_idle(dbapi_conn, record, proxy):
    idle_since = record.info.get("idle_since")
    if idle_since is None or time.monotonic() - idle_since < _IDLE_PING_S:
        return
    try:
        cur = dbapi_conn.cursor()
        cur.execute("SELECT 1")
        cur.fetchall()
        cur.close()
    except Exception as e:  # stale: the pool discards it and opens a fresh connection
        raise exc.DisconnectionError() from e


def warm_pool(n: int = 3) -> None:
    """Open n pooled connections in the background (a new one to Azure costs ~1.5 s)."""
    def _open():
        try:
            conn = engine.connect()
            conn.close()
        except Exception as e:  # never block or crash startup
            logging.getLogger(__name__).warning("DB warm-up failed: %s", e)

    for _ in range(max(0, n)):
        threading.Thread(target=_open, daemon=True).start()


SessionLocal = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
