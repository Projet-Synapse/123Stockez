import { EventEmitter } from 'node:events';
import type { DbQueryExecutor } from '../db/client.js';

export type ChangeEntityType = 'record' | 'file';
export type ChangeOp = 'upsert' | 'delete' | 'move' | 'trash' | 'restore';

export interface ChangeEvent {
  seq: number;
  appSlug: string;
  ownerId: string;
  entityType: ChangeEntityType;
  collectionOrPath: string;
  entityId: string;
  op: ChangeOp;
  version: number;
  payload: Record<string, unknown>;
  createdAt: string;
}

export class ChangeHub {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  private channel(appSlug: string, ownerId: string): string {
    return `${appSlug}::${ownerId}`;
  }

  async recordAndPublish(
    db: DbQueryExecutor,
    input: Omit<ChangeEvent, 'seq' | 'createdAt'>,
  ): Promise<ChangeEvent> {
    const res = await db.query<{ seq: string; created_at: string }>(
      `INSERT INTO stockez_core.change_events
         (app_slug, owner_id, entity_type, collection_or_path, entity_id, op, version, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       RETURNING seq::text, created_at`,
      [
        input.appSlug,
        input.ownerId,
        input.entityType,
        input.collectionOrPath,
        input.entityId,
        input.op,
        input.version,
        JSON.stringify(input.payload),
      ],
    );
    const event: ChangeEvent = {
      ...input,
      seq: Number(res.rows[0].seq),
      createdAt: res.rows[0].created_at,
    };
    this.emitter.emit(this.channel(event.appSlug, event.ownerId), event);
    return event;
  }

  subscribe(appSlug: string, ownerId: string, listener: (event: ChangeEvent) => void): () => void {
    const ch = this.channel(appSlug, ownerId);
    this.emitter.on(ch, listener);
    return () => {
      this.emitter.off(ch, listener);
    };
  }
}
