-- A membership change affects that member's authority, not every viewer's
-- unread history. The old room-only hint could not distinguish the subject
-- and repeatedly withdrew unrelated accounts' in-flight summaries. Keep this
-- routing metadata internal; browser hints retain their content-free shape.
CREATE OR REPLACE FUNCTION chat_room_publish_live_change(kind text, room_id uuid, message_id uuid DEFAULT NULL, user_id text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE payload jsonb;
BEGIN
  IF kind NOT IN ('chat.room.message_created','chat.room.access_changed','chat.room.account_changed','chat.room.membership_changed') THEN
    RAISE EXCEPTION 'Unsupported room change';
  END IF;
  payload := jsonb_build_object('version',1,'eventId',gen_random_uuid()::text,'type',kind,
    'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  IF kind='chat.room.account_changed' THEN payload:=payload||jsonb_build_object('userId',user_id);
  ELSE payload:=payload||jsonb_build_object('roomId',room_id);
    IF kind='chat.room.message_created' THEN payload:=payload||jsonb_build_object('messageId',message_id); END IF;
    IF kind='chat.room.membership_changed' THEN
      IF user_id IS NULL THEN RAISE EXCEPTION 'Membership routing requires its account'; END IF;
      payload:=payload||jsonb_build_object('userId',user_id);
    END IF;
  END IF;
  IF kind='chat.room.membership_changed' AND octet_length(payload::text)>2048 THEN
    -- A valid database account can have a large UTF-8 identifier. Precision
    -- must never turn its old room fence into a silently dropped notification.
    payload:=(payload-'userId')||jsonb_build_object('type','chat.room.access_changed');
  END IF;
  IF octet_length(payload::text)<=2048 THEN PERFORM pg_notify('tutorseekers_realtime',payload::text); END IF;
END $$;

CREATE OR REPLACE FUNCTION chat_room_live_membership_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE affected_identity uuid; affected_room uuid; affected_user text;
BEGIN
  IF TG_OP='UPDATE' AND ROW(OLD."membershipRole",OLD."membershipStatus",OLD."membershipGeneration",OLD."restrictionRevision",OLD."historyStartSequence",OLD."joinedAt",OLD."leftAt")
    IS NOT DISTINCT FROM ROW(NEW."membershipRole",NEW."membershipStatus",NEW."membershipGeneration",NEW."restrictionRevision",NEW."historyStartSequence",NEW."joinedAt",NEW."leftAt") THEN RETURN NEW; END IF;
  IF TG_OP='DELETE' THEN affected_identity:=OLD."identityId"; affected_room:=OLD."roomId";
  ELSE affected_identity:=NEW."identityId"; affected_room:=NEW."roomId"; END IF;
  EXECUTE format('SELECT "userId" FROM %I.messaging_identity WHERE id=$1',TG_TABLE_SCHEMA) INTO affected_user USING affected_identity;
  IF affected_user IS NULL THEN
    -- Retired/deleted identities have no trusted account target. Preserve the
    -- conservative legacy room fence instead of guessing who lost access.
    EXECUTE format('SELECT %I.chat_room_publish_live_change($1,$2)',TG_TABLE_SCHEMA)
      USING 'chat.room.access_changed',affected_room;
  ELSE
    EXECUTE format('SELECT %I.chat_room_publish_live_change($1,$2,NULL,$3)',TG_TABLE_SCHEMA)
      USING 'chat.room.membership_changed',affected_room,affected_user;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;

REVOKE ALL ON FUNCTION chat_room_publish_live_change(text,uuid,uuid,text),chat_room_live_membership_changed() FROM PUBLIC;
