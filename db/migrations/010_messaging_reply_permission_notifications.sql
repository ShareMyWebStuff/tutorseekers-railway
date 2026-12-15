-- Reply-only changes preserve historical read/count access. Invalidate just
-- the affected conversations; migration009 still handles read-access changes.
-- Notifications share the writer's transaction and contain no block details.
CREATE FUNCTION messaging_notify_reply_permission_changed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  blocker_identity uuid;
  blocked_identity uuid;
  target_conversation uuid;
  affected_sql text;
  event_payload text;
BEGIN
  IF TG_TABLE_NAME = 'user_block' THEN
    IF TG_OP = 'DELETE' THEN
      blocker_identity := OLD."blockerIdentityId";
      blocked_identity := OLD."blockedIdentityId";
    ELSE
      blocker_identity := NEW."blockerIdentityId";
      blocked_identity := NEW."blockedIdentityId";
    END IF;
    -- Start from the changed identity's indexed active memberships and probe
    -- the pair's other membership by its primary key, never all conversations.
    affected_sql := pg_catalog.format(
      'SELECT c.id FROM %1$I.conversation_participant blocker
       JOIN %1$I.conversation_participant blocked
         ON blocked."conversationId"=blocker."conversationId" AND blocked."identityId"=$2
       JOIN %1$I.conversation c ON c.id=blocker."conversationId"
       WHERE blocker."identityId"=$1 AND blocker.status=''active'' AND blocker."leftAt" IS NULL
         AND blocked.status=''active'' AND blocked."leftAt" IS NULL
         AND c."conversationType"=''direct'' AND c.status IN (''active'',''closed'')', TG_TABLE_SCHEMA);
  ELSE
    -- This trigger is restricted to active <-> closed transitions. Restricted
    -- access changes already notify all affected users through migration009.
    target_conversation := NEW.id;
    affected_sql := 'SELECT $3::uuid';
  END IF;

  FOR target_conversation IN EXECUTE affected_sql
    USING blocker_identity, blocked_identity, target_conversation
  LOOP
    event_payload := pg_catalog.json_build_object(
      'version', 1, 'eventId', pg_catalog.gen_random_uuid()::text,
      'type', 'conversation.capabilities_changed',
      'occurredAt', pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'conversationId', target_conversation::text
    )::text;
    IF pg_catalog.octet_length(event_payload) <= 2048 THEN
      PERFORM pg_catalog.pg_notify('tutorseekers_realtime', event_payload);
    END IF;
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messaging_block_reply_permission_changed
AFTER INSERT OR DELETE ON user_block
FOR EACH ROW EXECUTE FUNCTION messaging_notify_reply_permission_changed();

CREATE TRIGGER messaging_conversation_reply_permission_changed
AFTER UPDATE OF status ON conversation
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status
  AND OLD.status IN ('active','closed') AND NEW.status IN ('active','closed'))
EXECUTE FUNCTION messaging_notify_reply_permission_changed();
