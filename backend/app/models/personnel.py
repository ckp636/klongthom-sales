from datetime import datetime, timedelta, timezone

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.sql.elements import quoted_name

from app.core.config import settings
from app.core.database import Base


class Personnel(Base):
    __tablename__ = quoted_name("mod7$_Personnel", True)

    p7PID: Mapped[int] = mapped_column("p7PID", Integer, primary_key=True, autoincrement=True)
    # optional home store — staff submit for whichever store they scan
    p7Sid: Mapped[int | None] = mapped_column("p7Sid", Integer, ForeignKey("mod7$_Store.s7Sid"), nullable=True)
    p7EmpCode: Mapped[str] = mapped_column("p7EmpCode", String(20), nullable=False, unique=True)
    p7LineUID: Mapped[str | None] = mapped_column("p7LineUID", String(64), nullable=True)
    # LINE display name from the last LINE login (07_line_display_name.sql); shown, never trusted
    p7LineName: Mapped[str | None] = mapped_column("p7LineName", String(100), nullable=True)
    p7User: Mapped[str | None] = mapped_column("p7User", String(50), nullable=True)
    p7PwdHash: Mapped[str | None] = mapped_column("p7PwdHash", String(255), nullable=True)
    p7FName: Mapped[str] = mapped_column("p7FName", String(50), nullable=False)
    p7LName: Mapped[str] = mapped_column("p7LName", String(50), nullable=False, default="")
    p7Nick: Mapped[str | None] = mapped_column("p7Nick", String(50), nullable=True)
    p7Role: Mapped[str] = mapped_column("p7Role", String(20), nullable=False, default="staff")
    p7Phone: Mapped[str | None] = mapped_column("p7Phone", String(20), nullable=True)
    p7Email: Mapped[str | None] = mapped_column("p7Email", String(100), nullable=True)
    p7Status: Mapped[bool] = mapped_column("p7Status", Boolean, nullable=False, default=True)
    p7LastLogin: Mapped[datetime | None] = mapped_column("p7LastLogin", DateTime, nullable=True)
    p7FirstLogin: Mapped[datetime | None] = mapped_column("p7FirstLogin", DateTime, nullable=True)  # 08_first_login.sql
    p7CreatedAt: Mapped[datetime] = mapped_column("p7CreatedAt", DateTime, server_default=func.sysutcdatetime())
    p7UpdatedAt: Mapped[datetime | None] = mapped_column("p7UpdatedAt", DateTime, nullable=True, onupdate=func.sysutcdatetime())

    @property
    def p7LastActive(self) -> datetime | None:
        """Last login or admin edit (UTC, naive). p7UpdatedAt also moves on every login."""
        return max((t for t in (self.p7LastLogin, self.p7UpdatedAt, self.p7CreatedAt) if t), default=None)

    @property
    def p7Inactive(self) -> bool:
        """Unused longer than LOGIN_INACTIVE_DAYS: the next login is refused and suspends it."""
        days, last = settings.LOGIN_INACTIVE_DAYS, self.p7LastActive
        if not days or last is None:
            return False
        return last < datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days)

    store: Mapped["Store | None"] = relationship("Store", back_populates="personnel")
    transactions: Mapped[list["Transaction"]] = relationship(
        "Transaction", back_populates="personnel", foreign_keys="Transaction.t1Pid"
    )

    @property
    def fullName(self) -> str:
        return f"{self.p7FName} {self.p7LName}".strip()
