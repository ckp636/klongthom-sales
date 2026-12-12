from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# backend/.env locally; on Vercel the same names come from project env vars.
_ENV_FILE = Path(__file__).resolve().parents[2] / ".env"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=_ENV_FILE,
        env_file_encoding="utf-8",
        case_sensitive=True,
        extra="ignore",
    )

    # No defaults for credentials — they must come from the environment.
    DB_HOST: str
    DB_PORT: int = 1433
    DB_USER: str
    DB_PASSWORD: str
    DB_NAME: str
    # Azure SQL requires TDS 7.4 (encrypted login). 7.0 cannot connect.
    DB_TDS_VERSION: str = "7.4"
    # Seconds one query may run before pymssql gives up (0 = wait forever). Keeps a blocked
    # query from holding a staff member's request until the function itself times out.
    DB_QUERY_TIMEOUT: int = Field(25, ge=0, le=280)

    API_PREFIX: str = "/api"
    CORS_ORIGINS: list[str] = ["http://localhost:8080", "http://127.0.0.1:8080"]
    LINE_CHANNEL_ID: str = ""
    SESSION_SECRET: str = ""
    SESSION_COOKIE_SECURE: bool = True
    SESSION_SECONDS: int = Field(8 * 60 * 60, gt=0, le=8 * 60 * 60)
    CRON_SECRET: str = ""
    PHOTO_MAX_BYTES: int = Field(2 * 1024 * 1024, gt=0, le=2 * 1024 * 1024)
    PHOTO_RETENTION_DAYS: int = Field(365, gt=0, le=365)

    @field_validator("CORS_ORIGINS")
    @classmethod
    def explicit_origins(cls, origins: list[str]) -> list[str]:
        if any(origin == "*" or origin.endswith("/") for origin in origins):
            raise ValueError("CORS_ORIGINS requires explicit origins without trailing slashes")
        return origins

    # POST /api/auth/login-dev logs in without LINE. Keep false in production.
    DEV_LOGIN_ENABLED: bool = False

    # HMAC key for store QR codes. When set, every submission must carry a
    # valid qrSig for its store; when empty, QR signatures are not checked.
    QR_HMAC_SECRET: str = ""

    # Temporary: let staff pick their store from a list instead of scanning
    # its QR code. A submission without qrSig is accepted (and logged as
    # storeVia="manual"). Turn off once every user has their QR set up.
    ALLOW_MANUAL_STORE_PICK: bool = False

    # Username/password login (p7User + p7PwdHash) for dev and staff training.
    # LINE login stays the normal way in; keep this off unless needed.
    PASSWORD_LOGIN_ENABLED: bool = False

    # An account unused this many days is suspended at its next login attempt;
    # an admin re-activates it (0 = off). "Used" = last login, or an admin edit.
    LOGIN_INACTIVE_DAYS: int = Field(90, ge=0)

    # A store the person reported at within this many days may be submitted to again
    # without scanning its QR (0 = off: always scan, unless ALLOW_MANUAL_STORE_PICK).
    RECENT_STORE_NO_QR_DAYS: int = Field(7, ge=0)

    # Connections opened in the background at startup (0 = off).
    DB_WARM_CONNECTIONS: int = Field(3, ge=0, le=10)


settings = Settings()
