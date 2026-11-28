-- MAVO profile completeness: username, private account and user blocking
ALTER TABLE "Profile" ADD COLUMN IF NOT EXISTS "username" TEXT;
ALTER TABLE "Profile" ADD COLUMN IF NOT EXISTS "isPrivate" BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS "Profile_username_key" ON "Profile" ("username") WHERE "username" IS NOT NULL;
CREATE TABLE IF NOT EXISTS "UserBlock" (
  "id" UUID PRIMARY KEY,
  "blockerId" UUID NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "blockedId" UUID NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserBlock_blockerId_blockedId_key" UNIQUE ("blockerId", "blockedId"),
  CONSTRAINT "UserBlock_no_self_block" CHECK ("blockerId" <> "blockedId")
);
CREATE INDEX IF NOT EXISTS "UserBlock_blockedId_createdAt_idx" ON "UserBlock" ("blockedId", "createdAt");
