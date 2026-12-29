export interface ICache {
  get(key: string): Promise<any>;

  hGet(key: string, field: string): Promise<any>;

  set(key: string, value: any, ttl?: number): void;

  hSet(key: string, field: string, value: any): Promise<void>;

  has(key: string): Promise<boolean>;

  keys(appendCriteria?: string): Promise<string[]>;

  delete(key: string | string[]): Promise<number>;

  hDelete(key: string, field: string): Promise<any>;

  /** Field names of a hash that start with `prefix`. */
  hFields(key: string, prefix: string): Promise<string[]>;

  /**
   * One scan page of the hash fields that start with `prefix`, with their values as stored.
   * Start with cursor 0; the scan is over when the cursor comes back as 0. A failure is thrown.
   */
  hScan(
    key: string,
    cursor: number,
    prefix: string,
    count: number,
  ): Promise<{ cursor: number; entries: [field: string, value: string][] }>;

  /** Deletes these fields of a hash in one call. A failure is thrown. */
  hDeleteFields(key: string, fields: string[]): Promise<number>;

  deleteAll(appendCriteria?: string): Promise<number>;
}
