-- Saved carts of signed-in customers, for "You left items in your cart" reminders.
CREATE TABLE IF NOT EXISTS carts (
  customer_id INTEGER PRIMARY KEY,
  items TEXT NOT NULL DEFAULT '[]',
  currency TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  reminded_at TEXT
);
CREATE INDEX IF NOT EXISTS carts_pending ON carts(reminded_at, updated_at);
