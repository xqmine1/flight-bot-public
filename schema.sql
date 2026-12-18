CREATE TABLE IF NOT EXISTS prefs (
  who TEXT NOT NULL, code TEXT NOT NULL, rev INTEGER NOT NULL,
  PRIMARY KEY(who, code)
);
CREATE TABLE IF NOT EXISTS deliveries (
  owner TEXT PRIMARY KEY, who TEXT NOT NULL, route TEXT NOT NULL,
  ticket TEXT NOT NULL, price INTEGER NOT NULL, near INTEGER NOT NULL,
  started INTEGER NOT NULL, until_ts INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('busy','sent','retry','unknown','cancelled'))
);
CREATE INDEX IF NOT EXISTS by_route ON deliveries(who,route,started);
