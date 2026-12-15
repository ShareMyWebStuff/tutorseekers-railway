-- Live count reconciliation has its own bounded allowance so multiple tabs do
-- not consume ordinary inbox/history browsing capacity. No counts are cached.
-- Reuse the existing fixed per-member/action rate-limit rows.
ALTER TABLE messaging_api_rate_limit
  DROP CONSTRAINT messaging_api_rate_limit_action_check;

ALTER TABLE messaging_api_rate_limit
  ADD CONSTRAINT messaging_api_rate_limit_action_check
  CHECK (action IN ('browse','recipients','create','send','read','archive','unread'));
