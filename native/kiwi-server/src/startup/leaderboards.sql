CREATE TABLE IF NOT EXISTS board (
    uuid                INTEGER PRIMARY KEY,
    name_id             TEXT NOT NULL,
    name                TEXT NOT NULL,
    category_id         TEXT NOT NULL,
    category            TEXT NOT NULL,
    reset_kind_override TEXT
);

CREATE TABLE IF NOT EXISTS board_contest (
    board_uuid INTEGER NOT NULL,
    anchor     BIGINT  NOT NULL,
    type       TEXT    NOT NULL,
    PRIMARY KEY (board_uuid, anchor)
);

-- A player's id is their Trove UID. Clubs have UIDs of their own that overlap
-- the players', so a club's id is negative and its UID is in club_id.
CREATE TABLE IF NOT EXISTS player (
    id         BIGINT PRIMARY KEY,
    name       TEXT NOT NULL,
    name_lower TEXT NOT NULL,
    club_id    BIGINT UNIQUE
);
CREATE INDEX IF NOT EXISTS player_name_lower ON player (name_lower);
CREATE SEQUENCE IF NOT EXISTS player_club_seq;

-- Every name a player has been seen under.
CREATE TABLE IF NOT EXISTS player_name (
    player_id  BIGINT NOT NULL,
    name_lower TEXT   NOT NULL,
    name       TEXT   NOT NULL,
    first_seen BIGINT NOT NULL,
    PRIMARY KEY (player_id, name_lower)
);
CREATE INDEX IF NOT EXISTS player_name_by_name ON player_name (name_lower);

CREATE TABLE IF NOT EXISTS entry (
    board_uuid INTEGER NOT NULL,
    anchor     BIGINT  NOT NULL,
    rank       INTEGER NOT NULL,
    score      DOUBLE PRECISION NOT NULL,
    player_id  BIGINT  NOT NULL
) PARTITION BY RANGE (anchor);

CREATE INDEX IF NOT EXISTS entry_brc ON entry (board_uuid, anchor, rank);
CREATE INDEX IF NOT EXISTS entry_pa  ON entry (player_id, anchor);
CREATE INDEX IF NOT EXISTS entry_a   ON entry (anchor);

CREATE TABLE IF NOT EXISTS activity_estimate (
    window_end      BIGINT PRIMARY KEY,
    window_start    BIGINT NOT NULL,
    duration_hours  DOUBLE PRECISION NOT NULL,
    estimate        INTEGER NOT NULL,
    boards_analyzed INTEGER NOT NULL,
    computed_at     BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_active (
    window_end BIGINT NOT NULL,
    player_id  BIGINT NOT NULL,
    PRIMARY KEY (window_end, player_id)
);

CREATE TABLE IF NOT EXISTS player_board_agg (
    player_id          BIGINT  NOT NULL,
    board_uuid         INTEGER NOT NULL,
    best_rank          INTEGER NOT NULL,
    appearances        BIGINT  NOT NULL,
    first_seen         BIGINT  NOT NULL,
    last_seen          BIGINT  NOT NULL,
    latest_rank        INTEGER NOT NULL,
    latest_score       DOUBLE PRECISION NOT NULL,
    last_folded_anchor BIGINT  NOT NULL,
    PRIMARY KEY (player_id, board_uuid)
);
ALTER TABLE player_board_agg ADD COLUMN IF NOT EXISTS last_rise BIGINT;

CREATE TABLE IF NOT EXISTS class_activity_estimate (
    class_index    INTEGER NOT NULL,
    window_end     BIGINT  NOT NULL,
    window_start   BIGINT  NOT NULL,
    duration_hours DOUBLE PRECISION NOT NULL,
    estimate       INTEGER NOT NULL,
    estimate_clean INTEGER,
    computed_at    BIGINT  NOT NULL,
    PRIMARY KEY (class_index, window_end)
);

CREATE TABLE IF NOT EXISTS player_rename (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    player_id   BIGINT NOT NULL,
    from_name   TEXT   NOT NULL,
    to_name     TEXT   NOT NULL,
    from_anchor BIGINT NOT NULL,
    to_anchor   BIGINT NOT NULL,
    UNIQUE (player_id, to_anchor)
);
CREATE INDEX IF NOT EXISTS player_rename_to_anchor ON player_rename (to_anchor DESC);

CREATE INDEX IF NOT EXISTS class_activity_we ON class_activity_estimate (window_end);
ALTER TABLE class_activity_estimate ADD COLUMN IF NOT EXISTS estimate_clean INTEGER;
ALTER TABLE activity_estimate ADD COLUMN IF NOT EXISTS estimate_24h INTEGER;
ALTER TABLE class_activity_estimate ADD COLUMN IF NOT EXISTS estimate_24h INTEGER;
ALTER TABLE class_activity_estimate ADD COLUMN IF NOT EXISTS estimate_24h_clean INTEGER;

CREATE TABLE IF NOT EXISTS class_activity_active (
    window_end   BIGINT  NOT NULL,
    class_index  INTEGER NOT NULL,
    player_id    BIGINT  NOT NULL,
    clean        BOOLEAN NOT NULL,
    PRIMARY KEY (window_end, class_index, player_id)
);
