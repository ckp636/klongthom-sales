from fastapi import Request
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.models.log import Log
from app.schemas.log import LogCreate

# Column names come from the LogCreate schema (never from user input). A plain INSERT:
# the ORM/Core insert would follow it with a SELECT scope_identity() round trip
# (the table has a trigger, so no OUTPUT clause) only to learn an id we never use.
_COLUMNS = tuple(LogCreate.model_fields)
_TABLE = Log.__table__.name
_INSERT = text(
    f"INSERT INTO [{_TABLE}] ({', '.join(f'[{c}]' for c in _COLUMNS)}) "
    f"VALUES ({', '.join(':' + c for c in _COLUMNS)})"
)


def write(db: Session, data: LogCreate, request: Request | None = None) -> None:
    """Append-only — mod9$_Logging rows are never updated or deleted
    (the database enforces this with a trigger)."""
    if request is not None:
        if data.l9IP is None:
            forwarded = request.headers.get("x-forwarded-for", "")
            data.l9IP = (forwarded.split(",")[0].strip() or (request.client.host if request.client else None))
        if data.l9UA is None:
            data.l9UA = request.headers.get("user-agent")
        if data.l9SessionID is None:
            data.l9SessionID = request.headers.get("x-session-id")
    db.flush()  # pending ORM changes first, so the audit row follows them in order
    db.execute(_INSERT, data.to_row())
