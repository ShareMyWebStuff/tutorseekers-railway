-- Reconciliation and presentation-backed read writes must not consume history,
-- send or private messaging budgets. Reuse the bounded durable per-user/action
-- rows; no cursor, message or historical membership data is changed.
ALTER TABLE chat_room_message_rate_limit
  DROP CONSTRAINT chat_room_message_rate_limit_action_check;
ALTER TABLE chat_room_message_rate_limit
  ADD CONSTRAINT chat_room_message_rate_limit_action_check
  CHECK (action IN ('message-read','message-send','unread-summary','unread-read'));
