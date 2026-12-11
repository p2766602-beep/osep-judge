-- 造訪計數器（2026-12-11由KV搬到D1）。k固定為'total'，n為累計次數。
CREATE TABLE IF NOT EXISTS counter (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL DEFAULT 0
);
