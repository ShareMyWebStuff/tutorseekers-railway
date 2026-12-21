-- PostgreSQL row locks require UPDATE on at least one column. Deployments may
-- grant UPDATE("messageId") solely for locking; actual metadata updates remain
-- forbidden, including changes to that column. No security-definer capability.
CREATE FUNCTION chat_room_guard_content_acceptance() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Accepted message metadata cannot be rewritten.' USING ERRCODE='42501';
END;
$$;
REVOKE ALL ON FUNCTION chat_room_guard_content_acceptance() FROM PUBLIC;
CREATE TRIGGER chat_room_content_acceptance_immutable
BEFORE UPDATE ON chat_room_content_acceptance
FOR EACH ROW EXECUTE FUNCTION chat_room_guard_content_acceptance();
