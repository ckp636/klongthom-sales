-- LINE display name, refreshed from the verified ID token at every LINE login.
-- Admins see it next to the system name (p7FName/p7LName), which they set themselves
-- because people's LINE names are often nicknames or decorations.
SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF COL_LENGTH(N'mod7$_Personnel', N'p7LineName') IS NULL
    ALTER TABLE [mod7$_Personnel] ADD p7LineName NVARCHAR(100) NULL;

COMMIT TRANSACTION;
