-- Run once after upgrade-order.sql. Cabinet membership is independent of parent_id.
SET SESSION lock_wait_timeout = 4;
ALTER TABLE library_items
  MODIFY kind ENUM('note','folder','file','sticky','upload','part','cabinet') NOT NULL,
  ALGORITHM=COPY, LOCK=SHARED;
ALTER TABLE library_items
  ADD COLUMN cabinet_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ALGORITHM=INSTANT;
