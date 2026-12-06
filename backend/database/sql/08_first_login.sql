-- First successful login per person (UTC). New LINE users are created at their first
-- login from a store QR, so this is also when they joined. Backfilled from audit logins.
SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF COL_LENGTH(N'mod7$_Personnel', N'p7FirstLogin') IS NULL
    ALTER TABLE [mod7$_Personnel] ADD p7FirstLogin DATETIME2(0) NULL;

COMMIT TRANSACTION;
GO

UPDATE p
SET p7FirstLogin = x.firstLogin
FROM [mod7$_Personnel] p
JOIN (SELECT l9Pid, MIN(l9CreatedAt) AS firstLogin
      FROM [mod9$_Logging]
      WHERE l9Action = N'login' AND l9Pid IS NOT NULL
      GROUP BY l9Pid) x ON x.l9Pid = p.p7PID
WHERE p.p7FirstLogin IS NULL;
GO
