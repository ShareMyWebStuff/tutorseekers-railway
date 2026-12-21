-- Accepted-send metadata only. No message body, contact detail or public grant.
CREATE TABLE chat_room_content_acceptance (
  "messageId" uuid PRIMARY KEY REFERENCES chat_room_message(id) ON DELETE CASCADE,
  "identityId" uuid NOT NULL REFERENCES messaging_identity(id) ON DELETE CASCADE,
  "roomId" uuid NOT NULL REFERENCES chat_room(id) ON DELETE CASCADE,
  fingerprint text CHECK (fingerprint IS NULL OR fingerprint ~ '^[a-f0-9]{64}$'),
  "acceptedAt" timestamptz NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  CHECK ("expiresAt">"acceptedAt" AND "expiresAt"<="acceptedAt"+interval '300 seconds')
);
CREATE INDEX chat_content_burst ON chat_room_content_acceptance ("identityId","acceptedAt" DESC);
CREATE INDEX chat_content_duplicate ON chat_room_content_acceptance ("identityId","roomId",fingerprint,"acceptedAt" DESC) WHERE fingerprint IS NOT NULL;
CREATE INDEX chat_content_expiry ON chat_room_content_acceptance ("expiresAt","messageId");
CREATE INDEX chat_content_room ON chat_room_content_acceptance ("roomId");
REVOKE ALL ON chat_room_content_acceptance FROM PUBLIC;
