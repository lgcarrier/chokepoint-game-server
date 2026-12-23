-- Reference schema for local tests. The Sites checkout applies this via a migration.
CREATE TABLE wire (
  room TEXT NOT NULL,
  role TEXT NOT NULL,
  host_hash TEXT NOT NULL,
  invite_hash TEXT NOT NULL,
  peer_hash TEXT,
  expires INTEGER NOT NULL,
  offered INTEGER NOT NULL,
  host_seq INTEGER NOT NULL DEFAULT 0,
  host_ack INTEGER NOT NULL DEFAULT 0,
  host_data TEXT NOT NULL DEFAULT '',
  peer_seq INTEGER NOT NULL DEFAULT 0,
  peer_ack INTEGER NOT NULL DEFAULT 0,
  peer_data TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (room, role)
);
CREATE INDEX wire_expiry ON wire(expires);
