-- The canonical room lock serializes these transitions with moderation.
-- Inactive rows retain a revision so an old request cannot recreate a pin.
CREATE TABLE chat_room_message_pin (
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "messageId" uuid NOT NULL,
  "pinnedByIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  active boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL CHECK (revision>0),
  PRIMARY KEY ("roomId","messageId"),
  FOREIGN KEY ("messageId","roomId") REFERENCES chat_room_message(id,"roomId"),
  UNIQUE ("roomId",revision)
);
CREATE INDEX chat_room_active_pins_idx ON chat_room_message_pin
  ("roomId","createdAt" DESC,"messageId" DESC) WHERE active;
REVOKE ALL ON chat_room_message_pin FROM PUBLIC;

ALTER TABLE chat_room_audit_event DROP CONSTRAINT "chat_room_audit_event_eventType_check";
ALTER TABLE chat_room_audit_event ADD CONSTRAINT "chat_room_audit_event_eventType_check" CHECK ("eventType" IN (
  'room_created','room_updated','room_status_changed','member_added','member_status_changed','member_role_changed',
  'restriction_imposed','restriction_strengthened','restriction_cleared','membership_restored','moderator_assigned','moderator_removed','membership_removed','voluntary_departure','membership_integrity_corrected',
  'membership_requested','membership_request_cancelled','membership_request_approved','membership_request_declined',
  'invitation_created','invitation_accepted','invitation_declined','invitation_revoked','invitation_expired','membership_workflow_resolved','membership_workflow_invalidated',
  'posting_mute_applied','posting_mute_extended','posting_mute_revoked','message_pinned','message_unpinned','pin_retired'));
ALTER TABLE chat_room_audit_event ADD COLUMN "pinMessageId" uuid,
  ADD FOREIGN KEY ("pinMessageId","roomId") REFERENCES chat_room_message(id,"roomId"),
  ADD CHECK (("eventType" IN ('message_pinned','message_unpinned','pin_retired')) = ("pinMessageId" IS NOT NULL));

-- Even a compatible older moderator or a disabled creator must retire the
-- association in the removal transaction. The existing moderation event
-- already invalidates the visible message for its permitted audience.
CREATE FUNCTION chat_room_retire_pin() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE retired uuid;
BEGIN
  EXECUTE format('UPDATE %1$I.chat_room_message_pin SET active=false,
    revision=(SELECT max(revision)+1 FROM %1$I.chat_room_message_pin WHERE "roomId"=$1)
    WHERE "roomId"=$1 AND "messageId"=$2 AND active RETURNING "messageId"',TG_TABLE_SCHEMA)
    INTO retired USING NEW."roomId",NEW."messageId";
  IF retired IS NOT NULL THEN
    EXECUTE format('INSERT INTO %1$I.chat_room_audit_event ("roomId","actorIdentityId","eventType","pinMessageId")
      VALUES ($1,(SELECT "actorIdentityId" FROM %1$I.chat_room_moderation_action WHERE id=$3),''pin_retired'',$2)',TG_TABLE_SCHEMA)
      USING NEW."roomId",retired,NEW."lastActionId";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_retire_removed_pin AFTER INSERT OR UPDATE OF removed ON chat_room_message_moderation
  FOR EACH ROW WHEN (NEW.removed) EXECUTE FUNCTION chat_room_retire_pin();
REVOKE ALL ON FUNCTION chat_room_retire_pin() FROM PUBLIC;
