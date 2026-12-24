-- One logical item per row. Large originals use ordered child rows of kind part.
CREATE TABLE IF NOT EXISTS library_items (
  id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  parent_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  kind ENUM('note','folder','file','sticky','upload','part','cabinet') NOT NULL,
  cabinet_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  body MEDIUMTEXT NULL,
  position_json JSON NULL,
  sort_order INT UNSIGNED NOT NULL DEFAULT 2147483647,
  on_shelf BOOLEAN NOT NULL DEFAULT FALSE,
  byte_size BIGINT UNSIGNED NOT NULL DEFAULT 0,
  part_no INT UNSIGNED NULL,
  payload MEDIUMBLOB NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY part_order (parent_id, part_no),
  KEY by_kind (kind, updated_at),
  CHECK ((kind = 'part') = (part_no IS NOT NULL)),
  CHECK (NOT on_shelf OR (kind IN ('folder','note','file') AND parent_id IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
