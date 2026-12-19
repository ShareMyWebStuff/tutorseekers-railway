-- Originals stay immutable. Composite target keys prevent cross-room evidence
-- references without copying message bodies into reports or notification data.
ALTER TABLE chat_room_message ADD CONSTRAINT chat_room_message_id_room_unique UNIQUE (id,"roomId");
CREATE SEQUENCE chat_room_moderation_change_sequence AS bigint;

CREATE TABLE chat_room_moderation_case (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "messageId" uuid NOT NULL UNIQUE,
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  category text NOT NULL CHECK (category IN ('harassment','abusive_language','hate_speech','sexual_inappropriate','child_safeguarding','grooming','threats','spam','scams','personal_information','dangerous_content','other')),
  protected boolean NOT NULL DEFAULT false,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','high','urgent')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','under_review','resolved_removed','resolved_no_action','escalated','closed_duplicate')),
  "assignedIdentityId" uuid REFERENCES messaging_identity(id),
  "duplicateOfCaseId" uuid REFERENCES chat_room_moderation_case(id),
  "reportCount" bigint NOT NULL DEFAULT 0 CHECK ("reportCount">=0),
  "authorAuthority" text NOT NULL DEFAULT 'room_member' CHECK ("authorAuthority" IN ('room_member','room_moderator','room_owner','platform_admin')),
  "decisionAuthority" text CHECK ("decisionAuthority" IN ('room_moderator','room_owner','platform_admin')),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision>=0),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "resolvedAt" timestamptz,
  FOREIGN KEY ("messageId","roomId") REFERENCES chat_room_message(id,"roomId"),
  CHECK (NOT protected OR priority IN ('high','urgent')),
  CHECK ((status IN ('resolved_removed','resolved_no_action','closed_duplicate'))=("resolvedAt" IS NOT NULL)),
  CHECK ((status='closed_duplicate')=("duplicateOfCaseId" IS NOT NULL)),
  CHECK ("duplicateOfCaseId" IS DISTINCT FROM id)
);
CREATE INDEX chat_room_moderation_case_queue_idx ON chat_room_moderation_case(protected,status,"createdAt" DESC,id DESC);
CREATE INDEX chat_room_moderation_case_room_idx ON chat_room_moderation_case("roomId",protected,"createdAt" DESC,id DESC);

CREATE TABLE chat_room_message_report (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "caseId" uuid NOT NULL REFERENCES chat_room_moderation_case(id),
  "messageId" uuid NOT NULL REFERENCES chat_room_message(id),
  "reporterIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  category text NOT NULL CHECK (category IN ('harassment','abusive_language','hate_speech','sexual_inappropriate','child_safeguarding','grooming','threats','spam','scams','personal_information','dangerous_content','other')),
  information text NOT NULL DEFAULT '' CHECK (char_length(information)<=2000 AND (category<>'other' OR messaging_trim(information)<>'')),
  "clientReportId" uuid NOT NULL,
  "requestFingerprint" text NOT NULL CHECK ("requestFingerprint" ~ '^[a-f0-9]{64}$'),
  active boolean NOT NULL DEFAULT true,
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE ("reporterIdentityId","clientReportId")
);
CREATE UNIQUE INDEX chat_room_message_report_active_idx ON chat_room_message_report("messageId","reporterIdentityId") WHERE active;
CREATE INDEX chat_room_message_report_case_idx ON chat_room_message_report("caseId","createdAt",id);
CREATE INDEX chat_room_message_report_conflict_idx ON chat_room_message_report("caseId","reporterIdentityId");
CREATE INDEX chat_room_message_report_case_category_idx ON chat_room_message_report("caseId",category);

CREATE TABLE chat_room_moderation_action (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "caseId" uuid NOT NULL REFERENCES chat_room_moderation_case(id),
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "messageId" uuid NOT NULL REFERENCES chat_room_message(id),
  "reportId" uuid REFERENCES chat_room_message_report(id),
  "actorIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  authority text NOT NULL CHECK (authority IN ('room_member','room_moderator','room_owner','platform_admin')),
  kind text NOT NULL CHECK (kind IN ('report_submitted','report_assigned','review_started','evidence_inspected','reporter_details_accessed','note_added','escalated','message_removed','message_restored','resolved_no_action','duplicate_closed','reopened')),
  "previousStatus" text CHECK ("previousStatus" IN ('open','under_review','resolved_removed','resolved_no_action','escalated','closed_duplicate')),
  "resultingStatus" text CHECK ("resultingStatus" IN ('open','under_review','resolved_removed','resolved_no_action','escalated','closed_duplicate')),
  "reasonCode" text NOT NULL CHECK ("reasonCode" IN ('report','assignment','review','inspection','reporter_access','note','escalation','removal','restoration','no_action','duplicate','reopen')),
  "protectedText" text CHECK (char_length("protectedText") BETWEEN 1 AND 2000 AND messaging_trim("protectedText")<>''),
  "correlationId" uuid NOT NULL DEFAULT gen_random_uuid(),
  "clientActionId" uuid,
  "requestFingerprint" text CHECK ("requestFingerprint" ~ '^[a-f0-9]{64}$'),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (("clientActionId" IS NULL)=("requestFingerprint" IS NULL))
);
CREATE UNIQUE INDEX chat_room_moderation_action_request_idx ON chat_room_moderation_action("actorIdentityId","clientActionId") WHERE "clientActionId" IS NOT NULL;
CREATE INDEX chat_room_moderation_action_case_idx ON chat_room_moderation_action("caseId","createdAt" DESC,id DESC);
CREATE INDEX chat_room_moderation_action_inspector_idx ON chat_room_moderation_action("actorIdentityId","caseId") WHERE kind='evidence_inspected';

CREATE TABLE chat_room_message_moderation (
  "messageId" uuid PRIMARY KEY,
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  removed boolean NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>=1),
  "changeSequence" bigint NOT NULL DEFAULT nextval('chat_room_moderation_change_sequence') CHECK ("changeSequence">0),
  "removalAuthority" text NOT NULL CHECK ("removalAuthority" IN ('room_moderator','room_owner','platform_admin')),
  "decisionAuthority" text NOT NULL CHECK ("decisionAuthority" IN ('room_moderator','room_owner','platform_admin')),
  "protectedRemoval" boolean NOT NULL DEFAULT false,
  "removalActionId" uuid NOT NULL REFERENCES chat_room_moderation_action(id),
  "lastActionId" uuid NOT NULL REFERENCES chat_room_moderation_action(id),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY ("messageId","roomId") REFERENCES chat_room_message(id,"roomId"),
  CHECK (NOT "protectedRemoval" OR "removalAuthority"='platform_admin')
);
CREATE INDEX chat_room_message_moderation_changes_idx ON chat_room_message_moderation("roomId","changeSequence" DESC) INCLUDE("messageId");
CREATE INDEX chat_room_message_moderation_removed_idx ON chat_room_message_moderation("messageId") WHERE removed;

CREATE TABLE chat_room_moderation_rate_limit (
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  lane text NOT NULL CHECK (lane IN ('ordinary','safeguarding')),
  period text NOT NULL CHECK (period IN ('short','hour')),
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount">0),
  PRIMARY KEY("userId",lane,period)
);

CREATE FUNCTION chat_room_moderation_guard_case() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE target_room uuid; target_status text; has_dependants boolean; old_rank integer; new_rank integer;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Moderation cases cannot be deleted.'; END IF;
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.id,NEW."messageId",NEW."roomId",NEW."createdAt",NEW."authorAuthority") IS DISTINCT FROM ROW(OLD.id,OLD."messageId",OLD."roomId",OLD."createdAt",OLD."authorAuthority")
      OR (OLD.protected AND NOT NEW.protected) OR NEW."reportCount"<OLD."reportCount" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Protected case provenance cannot be rewritten.';
    END IF;
    old_rank:=CASE OLD."decisionAuthority" WHEN 'platform_admin' THEN 3 WHEN 'room_owner' THEN 2 WHEN 'room_moderator' THEN 1 ELSE 0 END;
    new_rank:=CASE NEW."decisionAuthority" WHEN 'platform_admin' THEN 3 WHEN 'room_owner' THEN 2 WHEN 'room_moderator' THEN 1 ELSE 0 END;
    IF new_rank<old_rank THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Historical case decision authority cannot be lowered.'; END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
      OLD.status IN ('open','under_review','escalated') AND NEW.status IN ('open','under_review','escalated','resolved_removed','resolved_no_action','closed_duplicate')
      OR OLD.status IN ('resolved_removed','resolved_no_action','closed_duplicate') AND NEW.status IN ('open','escalated')
      OR OLD.status='resolved_removed' AND NEW.status='resolved_no_action'
    ) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Invalid moderation case transition.'; END IF;
    IF NEW.status='closed_duplicate' THEN
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.chat_room_moderation_case WHERE "duplicateOfCaseId"=$1)',TG_TABLE_SCHEMA) INTO has_dependants USING NEW.id;
      IF has_dependants IS TRUE THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A duplicate target cannot itself become a duplicate.'; END IF;
    END IF;
    NEW.revision:=OLD.revision+1; NEW."updatedAt":=clock_timestamp(); NEW."createdAt":=OLD."createdAt";
  ELSE
    EXECUTE format('SELECT CASE WHEN account.role=''admin'' THEN ''platform_admin'' WHEN message."senderIdentityId"=room."ownerIdentityId" THEN ''room_owner'' WHEN member."membershipRole"=''moderator'' THEN ''room_moderator'' ELSE ''room_member'' END FROM %1$I.chat_room_message message JOIN %1$I.chat_room room ON room.id=message."roomId" JOIN %1$I.messaging_identity identity ON identity.id=message."senderIdentityId" LEFT JOIN %1$I."user" account ON account.id=identity."userId" JOIN %1$I.chat_room_member member ON member."roomId"=message."roomId" AND member."identityId"=message."senderIdentityId" WHERE message.id=$1',TG_TABLE_SCHEMA) INTO NEW."authorAuthority" USING NEW."messageId";
    NEW.revision:=0; NEW."createdAt":=clock_timestamp(); NEW."updatedAt":=NEW."createdAt";
  END IF;
  IF NEW.category IN ('sexual_inappropriate','child_safeguarding','grooming') OR NEW.status='escalated' THEN NEW.protected:=true; END IF;
  IF NEW.protected AND NEW.priority='normal' THEN NEW.priority:='high'; END IF;
  NEW."resolvedAt":=CASE WHEN NEW.status IN ('resolved_removed','resolved_no_action','closed_duplicate') THEN COALESCE(OLD."resolvedAt",clock_timestamp()) ELSE NULL END;
  IF NEW."duplicateOfCaseId" IS NOT NULL THEN
    EXECUTE format('SELECT "roomId",status FROM %I.chat_room_moderation_case WHERE id=$1',TG_TABLE_SCHEMA) INTO target_room,target_status USING NEW."duplicateOfCaseId";
    IF target_room IS DISTINCT FROM NEW."roomId" OR target_status='closed_duplicate' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A duplicate target requires an available same-room case.'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_moderation_case_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_moderation_case FOR EACH ROW EXECUTE FUNCTION chat_room_moderation_guard_case();

CREATE FUNCTION chat_room_moderation_guard_report() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE target_message uuid;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Message reports cannot be deleted.'; END IF;
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.id,NEW."caseId",NEW."messageId",NEW."reporterIdentityId",NEW.category,NEW.information,NEW."clientReportId",NEW."requestFingerprint",NEW."createdAt")
      IS DISTINCT FROM ROW(OLD.id,OLD."caseId",OLD."messageId",OLD."reporterIdentityId",OLD.category,OLD.information,OLD."clientReportId",OLD."requestFingerprint",OLD."createdAt") OR (NOT OLD.active AND NEW.active) THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Submitted report evidence is immutable.';
    END IF;
  ELSE
    EXECUTE format('SELECT "messageId" FROM %I.chat_room_moderation_case WHERE id=$1',TG_TABLE_SCHEMA) INTO target_message USING NEW."caseId";
    IF target_message IS DISTINCT FROM NEW."messageId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A report requires its exact case target.'; END IF;
    NEW."createdAt":=clock_timestamp(); NEW.active:=true;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_message_report_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_message_report FOR EACH ROW EXECUTE FUNCTION chat_room_moderation_guard_report();

CREATE FUNCTION chat_room_moderation_guard_action() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE target_message uuid; target_room uuid; report_case uuid;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Moderation actions are append only.'; END IF;
  EXECUTE format('SELECT "messageId","roomId" FROM %I.chat_room_moderation_case WHERE id=$1',TG_TABLE_SCHEMA) INTO target_message,target_room USING NEW."caseId";
  IF target_message IS DISTINCT FROM NEW."messageId" OR target_room IS DISTINCT FROM NEW."roomId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='An audit requires its exact protected case target.'; END IF;
  IF NEW."reportId" IS NOT NULL THEN
    EXECUTE format('SELECT "caseId" FROM %I.chat_room_message_report WHERE id=$1',TG_TABLE_SCHEMA) INTO report_case USING NEW."reportId";
    IF report_case IS DISTINCT FROM NEW."caseId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='An audit report must belong to its case.'; END IF;
  END IF;
  NEW."createdAt":=clock_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER chat_room_moderation_action_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_moderation_action FOR EACH ROW EXECUTE FUNCTION chat_room_moderation_guard_action();

CREATE FUNCTION chat_room_moderation_guard_state() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE action_message uuid; action_room uuid; action_kind text; action_authority text; last_message uuid; last_room uuid; last_kind text; last_authority text; old_rank integer; new_rank integer;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Moderation visibility history cannot be reset.'; END IF;
  IF TG_OP='UPDATE' AND ROW(NEW."messageId",NEW."roomId") IS DISTINCT FROM ROW(OLD."messageId",OLD."roomId") THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Moderation target cannot be rewritten.'; END IF;
  EXECUTE format('SELECT "messageId","roomId",kind,authority FROM %I.chat_room_moderation_action WHERE id=$1',TG_TABLE_SCHEMA)
    INTO action_message,action_room,action_kind,action_authority USING NEW."removalActionId";
  IF action_message IS DISTINCT FROM NEW."messageId" OR action_room IS DISTINCT FROM NEW."roomId" OR action_kind<>'message_removed' OR action_authority IS DISTINCT FROM NEW."removalAuthority" THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Removal authority requires immutable action provenance.';
  END IF;
  EXECUTE format('SELECT "messageId","roomId",kind,authority FROM %I.chat_room_moderation_action WHERE id=$1',TG_TABLE_SCHEMA)
    INTO last_message,last_room,last_kind,last_authority USING NEW."lastActionId";
  IF last_message IS DISTINCT FROM NEW."messageId" OR last_room IS DISTINCT FROM NEW."roomId" OR last_kind IS DISTINCT FROM (CASE WHEN NEW.removed THEN 'message_removed' ELSE 'message_restored' END) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A visibility change requires matching immutable audit evidence.';
  END IF;
  IF TG_OP='UPDATE' THEN
    old_rank:=CASE OLD."decisionAuthority" WHEN 'platform_admin' THEN 3 WHEN 'room_owner' THEN 2 ELSE 1 END;
    new_rank:=CASE last_authority WHEN 'platform_admin' THEN 3 WHEN 'room_owner' THEN 2 WHEN 'room_moderator' THEN 1 ELSE 0 END;
    IF new_rank<old_rank OR (OLD."protectedRemoval" AND last_authority<>'platform_admin') THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Historical removal authority cannot be weakened.';
    END IF;
  END IF;
  NEW."decisionAuthority":=last_authority;
  IF TG_OP='INSERT' THEN
    IF NOT NEW.removed THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A visibility marker starts with an audited removal.'; END IF;
    NEW.revision:=1;
  ELSE
    IF ROW(NEW.removed,NEW."removalAuthority",NEW."protectedRemoval",NEW."removalActionId",NEW."lastActionId") IS NOT DISTINCT FROM ROW(OLD.removed,OLD."removalAuthority",OLD."protectedRemoval",OLD."removalActionId",OLD."lastActionId") THEN
      NEW.revision:=OLD.revision; NEW."changeSequence":=OLD."changeSequence"; NEW."updatedAt":=OLD."updatedAt"; RETURN NEW;
    END IF;
    NEW.revision:=OLD.revision+1;
  END IF;
  NEW."changeSequence":=nextval(format('%I.chat_room_moderation_change_sequence',TG_TABLE_SCHEMA)::regclass); NEW."updatedAt":=clock_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER chat_room_message_moderation_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_message_moderation FOR EACH ROW EXECUTE FUNCTION chat_room_moderation_guard_state();

CREATE FUNCTION chat_room_moderation_publish_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE payload text; was_protected boolean;
BEGIN
  IF TG_TABLE_NAME='chat_room_message_moderation' THEN
    IF TG_OP='UPDATE' AND NEW.revision=OLD.revision THEN RETURN NEW; END IF;
    payload:=json_build_object('version',1,'eventId',gen_random_uuid()::text,'type','chat.room.message_moderated',
      'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'roomId',NEW."roomId",'messageId',NEW."messageId",'revision',NEW.revision::text,'removed',NEW.removed)::text;
  ELSE
    was_protected:=CASE WHEN TG_OP='INSERT' THEN NEW.protected ELSE OLD.protected END;
    payload:=json_build_object('version',1,'eventId',gen_random_uuid()::text,'type','chat.moderation.case_changed',
      'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'caseId',NEW.id,'roomId',NEW."roomId",'protected',NEW.protected,'wasProtected',was_protected)::text;
  END IF;
  IF octet_length(payload)<=2048 THEN PERFORM pg_notify('tutorseekers_realtime',payload); END IF; RETURN NEW;
END $$;
CREATE TRIGGER chat_room_message_moderation_changed AFTER INSERT OR UPDATE ON chat_room_message_moderation FOR EACH ROW EXECUTE FUNCTION chat_room_moderation_publish_change();
CREATE TRIGGER chat_room_moderation_case_changed AFTER INSERT OR UPDATE ON chat_room_moderation_case FOR EACH ROW EXECUTE FUNCTION chat_room_moderation_publish_change();

ALTER TABLE chat_room_message_rate_limit DROP CONSTRAINT chat_room_message_rate_limit_action_check;
ALTER TABLE chat_room_message_rate_limit ADD CONSTRAINT chat_room_message_rate_limit_action_check
  CHECK (action IN ('message-read','message-send','unread-summary','unread-read','notification-read','notification-write','moderation-read','moderation-write'));
REVOKE ALL ON chat_room_moderation_case,chat_room_message_report,chat_room_moderation_action,chat_room_message_moderation,chat_room_moderation_rate_limit FROM PUBLIC;
REVOKE ALL ON SEQUENCE chat_room_moderation_change_sequence FROM PUBLIC;
REVOKE ALL ON FUNCTION chat_room_moderation_guard_case(),chat_room_moderation_guard_report(),chat_room_moderation_guard_action(),chat_room_moderation_guard_state(),chat_room_moderation_publish_change() FROM PUBLIC;
