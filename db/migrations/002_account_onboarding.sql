-- Existing members keep their saved type. New identities remain pending until
-- they explicitly complete account setup; no registration silently becomes Student.
ALTER TABLE "user" DROP CONSTRAINT "user_role_check";
ALTER TABLE "user" ADD CONSTRAINT "user_role_check"
  CHECK ("role" IN ('pending', 'admin', 'student', 'tutor', 'parent_guardian'));
ALTER TABLE "user" ALTER COLUMN "role" SET DEFAULT 'pending';
