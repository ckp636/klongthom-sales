from datetime import datetime, timezone
import os
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.personnel import Personnel
from app.repositories import personnel_repo, store_repo, transaction_repo
from app.schemas.log import LogCreate
from app.schemas.personnel import PersonnelOut
from app.schemas.store import StoreOut
from app.services import log_service
from app.services.security import hash_password, verify_password, verify_qr
from app.services.auth_service import (
    CurrentPerson, Database, clear_session, issue_session, verify_line_token,
)

router = APIRouter(prefix="/auth", tags=["auth"])


class LoginRequest(BaseModel):
    id_token: str = Field(min_length=1, max_length=8192)
    # the store QR the person arrived with: lets a first-time LINE user join as staff
    storeCode: str | None = Field(None, max_length=20)
    qrSig: str | None = Field(None, max_length=64)


class PasswordLoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=1, max_length=128)


class LoginOptions(BaseModel):
    passwordLogin: bool


_dummy_hash: str | None = None  # compared against when the username is unknown (same timing)


class DevLoginRequest(BaseModel):
    """Pick a person by id, or the first active person with this role."""

    p7PID: int | None = None
    role: Literal["staff", "admin"] | None = None

    @model_validator(mode="after")
    def one_of(self) -> "DevLoginRequest":
        if (self.p7PID is None) == (self.role is None):
            raise ValueError("send exactly one of p7PID or role")
        return self


class LoginResponse(BaseModel):
    personnel: PersonnelOut
    store: StoreOut | None = None  # home store, if the person has one
    lastStore: StoreOut | None = None  # store of their latest report, else home store: the default
    manualStorePick: bool = False  # settings.ALLOW_MANUAL_STORE_PICK
    lastStoreNoQr: bool = False  # lastStore had a report within RECENT_STORE_NO_QR_DAYS: submit without a scan
    registered: bool = False  # this login created the account (first LINE login at a store QR)


def _finish_login(db: Session, person: Personnel, method: str, request: Request, response: Response,
                  extra: dict | None = None) -> LoginResponse:
    if not person.p7Status:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "บัญชีนี้ถูกระงับ กรุณาติดต่อผู้ดูแลระบบ")
    if person.p7Inactive:
        last = person.p7LastActive
        person.p7Status = False
        log_service.write(db, LogCreate(
            l9Type="audit", l9Module="auth", l9Action="suspend_inactive", l9Page="/login",
            l9Component={"line": "btn_line_login", "password": "btn_password_login"}.get(method, "btn_dev_login"),
            l9Pid=person.p7PID, l9RefTable="mod7$_Personnel", l9RefID=person.p7PID,
            l9OldVal={"p7Status": True, "lastActive": last.isoformat() if last else None},
            l9NewVal={"p7Status": False, "inactiveDays": settings.LOGIN_INACTIVE_DAYS},
        ), request)
        db.commit()  # keep the suspension: the error below would roll it back
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            f"บัญชีนี้ไม่ได้ใช้งานเกิน {settings.LOGIN_INACTIVE_DAYS} วัน จึงถูกระงับ กรุณาติดต่อผู้ดูแลระบบ")
    person.p7LastLogin = datetime.now(timezone.utc).replace(tzinfo=None)
    if person.p7FirstLogin is None:
        person.p7FirstLogin = person.p7LastLogin
    db.flush()
    log_service.write(db, LogCreate(
        l9Type="audit", l9Module="auth", l9Action="login",
        l9Page="/login", l9Component={"line": "btn_line_login", "password": "btn_password_login"}.get(method, "btn_dev_login"),
        l9Pid=person.p7PID, l9Sid=person.p7Sid, l9NewVal={"method": method, **(extra or {})},
    ), request)
    issue_session(response, person.p7PID)
    return _login_response(db, person)


def _login_response(db: Session, person: Personnel) -> LoginResponse:
    last = transaction_repo.default_store(db, person)
    recent = transaction_repo.recent_store(db, person.p7PID, settings.RECENT_STORE_NO_QR_DAYS)
    return LoginResponse(
        lastStoreNoQr=bool(last and recent and recent.s7Sid == last.s7Sid),
        personnel=PersonnelOut.model_validate(person),
        store=StoreOut.model_validate(person.store) if person.store else None,
        lastStore=StoreOut.model_validate(last) if last else None,
        manualStorePick=settings.ALLOW_MANUAL_STORE_PICK,
    )


@router.post("/login", response_model=LoginResponse)
def login(body: LoginRequest, request: Request, response: Response, db: Database):
    line = verify_line_token(body.id_token)
    person = personnel_repo.get_by_line_uid(db, line.user_id)
    if not person:
        person = _register_at_store(db, line, body, request)
        result = _finish_login(db, person, "line", request, response)
        result.registered = True
        return result
    extra = {}
    if line.display_name and line.display_name != person.p7LineName:
        extra = {"lineName": line.display_name, "oldLineName": person.p7LineName}
        person.p7LineName = line.display_name
    return _finish_login(db, person, "line", request, response, extra)


def _register_at_store(db: Session, line, body: LoginRequest, request: Request) -> Personnel:
    """First LINE login: anyone holding a valid store QR joins as staff, no approval step."""
    store = store_repo.get_by_code(db, body.storeCode) if body.storeCode else None
    if not store or not store.s7Status or not verify_qr(store.s7Code, store.s7QrVer, body.qrSig):
        raise HTTPException(status.HTTP_404_NOT_FOUND,
                            "ยังไม่มีบัญชีผู้ใช้ — สแกน QR Code ของร้านด้วย LINE เพื่อเริ่มใช้งานครั้งแรก")
    try:
        with db.begin_nested():
            person = personnel_repo.create_from_line(db, line.user_id, line.display_name, store.s7Sid)
    except IntegrityError:  # the same person registered in a parallel request
        person = personnel_repo.get_by_line_uid(db, line.user_id)
        if not person:
            raise
        return person
    log_service.write(db, LogCreate(
        l9Type="audit", l9Module="personnel", l9Action="register", l9Page="/login",
        l9Component="btn_line_login", l9Pid=person.p7PID, l9Sid=store.s7Sid,
        l9RefTable="mod7$_Personnel", l9RefID=person.p7PID,
        l9NewVal={"p7EmpCode": person.p7EmpCode, "p7FName": person.p7FName, "p7Role": "staff",
                  "p7Sid": store.s7Sid, "via": "store_qr"},
    ), request)
    return person


@router.post("/login-dev", response_model=LoginResponse)
def login_dev(body: DevLoginRequest, request: Request, response: Response, db: Database):
    """DEV only (DEV_LOGIN_ENABLED=true) — log in without LINE."""
    if not settings.DEV_LOGIN_ENABLED or os.getenv("VERCEL"):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not Found")
    person = (personnel_repo.get_by_id(db, body.p7PID) if body.p7PID is not None
              else personnel_repo.get_first_by_role(db, body.role))
    if not person:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Personnel not found")
    return _finish_login(db, person, "dev", request, response)


@router.get("/options", response_model=LoginOptions)
def login_options():
    """Public: which login methods the login screen should offer."""
    return LoginOptions(passwordLogin=settings.PASSWORD_LOGIN_ENABLED)


@router.post("/login-password", response_model=LoginResponse)
def login_password(body: PasswordLoginRequest, request: Request, response: Response, db: Database):
    """Username + password (PASSWORD_LOGIN_ENABLED=true) — dev and staff training."""
    global _dummy_hash
    if not settings.PASSWORD_LOGIN_ENABLED:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not Found")
    person = personnel_repo.get_by_user(db, body.username.strip())
    if person is None and _dummy_hash is None:
        _dummy_hash = hash_password("not-a-real-password")
    valid = verify_password(body.password, person.p7PwdHash if person else _dummy_hash)
    if not person or not valid:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง")
    return _finish_login(db, person, "password", request, response)


@router.get("/me", response_model=LoginResponse)
def me(person: CurrentPerson, db: Database):
    return _login_response(db, person)


@router.post("/logout", status_code=204)
def logout(request: Request, response: Response, person: CurrentPerson, db: Database):
    log_service.write(db, LogCreate(
        l9Type="audit", l9Module="auth", l9Action="logout", l9Pid=person.p7PID,
        l9Page="/login", l9Component="btn_logout",
    ), request)
    clear_session(response)
