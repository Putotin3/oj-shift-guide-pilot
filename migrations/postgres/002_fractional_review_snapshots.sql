-- Preserve the existing SQLite behavior: each guide receives a fractional share
-- of reviews on a tour assigned to multiple active guides. SQLite INTEGER affinity
-- retained those fractions; PostgreSQL BIGINT rejects them. Keep snapshot math and
-- business meaning unchanged. Do not rewrite the applied baseline.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM guidepay.review_snapshots
    WHERE abs(review_count::numeric) > 9007199254740991
       OR abs(one_star_count::numeric) > 9007199254740991
       OR abs(two_star_count::numeric) > 9007199254740991
       OR abs(three_star_count::numeric) > 9007199254740991
       OR abs(four_star_count::numeric) > 9007199254740991
       OR abs(five_star_count::numeric) > 9007199254740991
  ) THEN
    RAISE EXCEPTION 'snapshot_count_precision_requires_review';
  END IF;
END;
$$;

ALTER TABLE guidepay.review_snapshots
  ALTER COLUMN review_count TYPE DOUBLE PRECISION USING review_count::double precision,
  ALTER COLUMN one_star_count TYPE DOUBLE PRECISION USING one_star_count::double precision,
  ALTER COLUMN two_star_count TYPE DOUBLE PRECISION USING two_star_count::double precision,
  ALTER COLUMN three_star_count TYPE DOUBLE PRECISION USING three_star_count::double precision,
  ALTER COLUMN four_star_count TYPE DOUBLE PRECISION USING four_star_count::double precision,
  ALTER COLUMN five_star_count TYPE DOUBLE PRECISION USING five_star_count::double precision;
