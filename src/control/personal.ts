import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { QueueSnapshot } from '../mobile/runtime.ts';

// No free text, addresses, device identifiers or channel data in reminder receipts.
// Triggers observe committed changes, including while the workbench is closed. They
// never dispatch work. The first qualifying event closes the one-shot subscription.
export function initPersonal(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS preference_reads(
      owner TEXT NOT NULL, digest TEXT NOT NULL, last_read TEXT NOT NULL, PRIMARY KEY(owner,digest));
    CREATE TABLE IF NOT EXISTS queue_observations(
      owner TEXT NOT NULL, task_id TEXT PRIMARY KEY, topic TEXT NOT NULL, ahead INTEGER NOT NULL, observed_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS queue_recent ON queue_observations(owner,observed_at);
    CREATE TABLE IF NOT EXISTS lab_reminders(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL, task_id TEXT NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, stopped_at TEXT, fired_at TEXT,
      event_task TEXT, read_at TEXT, UNIQUE(owner,topic));
    CREATE TRIGGER IF NOT EXISTS reminder_task_finished AFTER UPDATE OF state,outcome ON tasks
      WHEN NEW.state IN ('done','failed','cancelled') AND coalesce(NEW.outcome,'')!='stop_pending'
       AND (OLD.state IN ('running','queued','waiting_user','waiting_event') OR OLD.outcome='stop_pending')
      BEGIN
        UPDATE lab_reminders SET fired_at=NEW.updated_at,event_task=NEW.id
          WHERE owner=NEW.owner_id AND topic='task:'||NEW.id AND fired_at IS NULL AND stopped_at IS NULL
            AND created_at<=NEW.updated_at AND NEW.updated_at<expires_at;
      END;
    CREATE TRIGGER IF NOT EXISTS reminder_case_decided AFTER UPDATE OF state,outcome ON tracked_cases
      WHEN NEW.state IN ('notifying','closed') AND NEW.outcome IN ('approved','rejected')
      BEGIN
        UPDATE lab_reminders SET fired_at=NEW.updated_at,event_task=NEW.task_id
          WHERE owner=NEW.owner AND topic='case:'||NEW.task_id AND fired_at IS NULL AND stopped_at IS NULL
            AND created_at<=NEW.updated_at AND NEW.updated_at<expires_at;
      END;
    CREATE TRIGGER IF NOT EXISTS reminder_case_stopped AFTER UPDATE OF state ON tracked_cases
      WHEN NEW.state='stopped'
      BEGIN
        UPDATE lab_reminders SET stopped_at=NEW.updated_at
          WHERE owner=NEW.owner AND topic='case:'||NEW.task_id AND fired_at IS NULL AND stopped_at IS NULL
            AND NEW.updated_at<expires_at;
      END;
    CREATE TRIGGER IF NOT EXISTS reminder_queue_below_three AFTER INSERT ON queue_observations
      WHEN NEW.ahead>=0 AND NEW.ahead<3
      BEGIN
        UPDATE lab_reminders SET fired_at=NEW.observed_at,event_task=NEW.task_id
          WHERE owner=NEW.owner AND topic=NEW.topic AND fired_at IS NULL AND stopped_at IS NULL
            AND created_at<=NEW.observed_at AND NEW.observed_at<expires_at;
      END;
  `);
}

export function personalDigest(owner: string, value: unknown) {
  return createHash('sha256').update(JSON.stringify([owner, value])).digest('hex');
}

// A read means the router requested this input. It cannot prove a model followed it.
export function recordPreferenceRead(db: DatabaseSync, owner: string, now: Date, content: string) {
  if (!content) return undefined;
  const keys = [...new Set(content.split('\n').map(line => personalDigest(owner, line)))];
  db.prepare(`INSERT INTO preference_reads(owner,digest,last_read)
    SELECT ?,value,? FROM json_each(?) WHERE 1
    ON CONFLICT(owner,digest) DO UPDATE SET last_read=excluded.last_read`)
    .run(owner, now.toISOString(), JSON.stringify(keys));
  return content;
}

export function recordQueue(db: DatabaseSync, owner: string, task: string, now: Date, q: QueueSnapshot) {
  if (q.ahead === null || q.ahead < 0 || !Number.isSafeInteger(q.ahead)) return;
  const topic = 'queue:' + personalDigest(owner, [q.restaurant, q.partySize, q.tableType, q.peopleRange]);
  db.prepare('INSERT OR IGNORE INTO queue_observations(owner,task_id,topic,ahead,observed_at) VALUES(?,?,?,?,?)')
    .run(owner, task, topic, q.ahead, now.toISOString());
}
