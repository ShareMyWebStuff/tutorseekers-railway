-- Dedicated administrative purpose for a bounded, room-level inspection.
-- Existing append-only event columns and grants suffice. No content or token is stored.
ALTER TABLE chat_room_audit_event DROP CONSTRAINT "chat_room_audit_event_eventType_check";
ALTER TABLE chat_room_audit_event ADD CONSTRAINT "chat_room_audit_event_eventType_check" CHECK ("eventType" IN (
  'room_created','room_updated','room_status_changed','member_added','member_status_changed','member_role_changed',
  'restriction_imposed','restriction_strengthened','restriction_cleared','membership_restored','moderator_assigned','moderator_removed','membership_removed','voluntary_departure','membership_integrity_corrected',
  'membership_requested','membership_request_cancelled','membership_request_approved','membership_request_declined',
  'invitation_created','invitation_accepted','invitation_declined','invitation_revoked','invitation_expired','membership_workflow_resolved','membership_workflow_invalidated',
  'posting_mute_applied','posting_mute_extended','posting_mute_revoked','message_pinned','message_unpinned','pin_retired','platform_pin_review'));
