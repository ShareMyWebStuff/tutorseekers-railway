-- Complete accounts that were waiting for the retired account-type selection.
-- Established account types, including Admin, retain their saved roles.
UPDATE "user" SET "role" = 'tutor', "updatedAt" = now() WHERE "role" = 'pending';

ALTER TABLE "user" DROP CONSTRAINT "user_role_check";
ALTER TABLE "user" ADD CONSTRAINT "user_role_check"
  CHECK ("role" IN ('admin', 'student', 'tutor', 'parent_guardian'));
ALTER TABLE "user" ALTER COLUMN "role" SET DEFAULT 'tutor';
