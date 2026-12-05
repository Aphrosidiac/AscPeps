-- Claude Code brain: each chat's own Claude Code session, and the last
-- message row that session has been shown.
--
-- Written by hand on purpose. `prisma migrate dev` also wanted to drop
-- orders_customer_name_trgm_idx and orders_order_number_trgm_idx — the
-- trigram indexes order search runs on, created in raw SQL by
-- 20260817024500_enable_pg_trgm_for_order_search and unknown to
-- schema.prisma. They stay.
ALTER TABLE "agent_threads" ADD COLUMN     "claudeSeq" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "claudeSessionId" TEXT;
