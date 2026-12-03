/**
 * A small in-memory IndexedDB for tests that exercise the web secret store.
 *
 * It covers the calls `lib/platform/secrets.ts` makes (open with an upgrade,
 * `get`, `getAll`, `count`, `put`, `delete`, `databases`, `deleteDatabase`)
 * and fires events asynchronously, like a browser does. `failWrites` makes
 * every write to one database's store fail, so a test can stand in for a
 * quota error or a blocked profile.
 */

type Row = Record<string, unknown>;

type FakeStore = { keyPath: string; rows: Map<unknown, Row> };

type FakeDatabase = { stores: Map<string, FakeStore> };

type Handlers = {
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  result: unknown;
  error: Error | null;
};

function request(): Handlers {
  return { onsuccess: null, onerror: null, result: undefined, error: null };
}

export type FakeIndexedDb = {
  factory: IDBFactory;
  databases: Map<string, FakeDatabase>;
  /** Makes writes to `store` in database `name` fail from now on. */
  failWrites(name: string, store: string): void;
  /** The rows of one store, or undefined when the database or store is missing. */
  rows(name: string, store: string): Map<unknown, Row> | undefined;
};

export function fakeIndexedDb(): FakeIndexedDb {
  const databases = new Map<string, FakeDatabase>();
  const failing = new Set<string>();

  function connection(name: string, database: FakeDatabase): IDBDatabase {
    const transaction = (storeName: string, mode: IDBTransactionMode) => {
      const pending: Array<() => void> = [];
      const tx = {
        error: null as Error | null,
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        objectStore(requested: string) {
          if (requested !== storeName) {
            // i18n-ignore-next-line: a test fake's own error, never shown to a person
            throw new Error(`store ${requested} not in transaction`);
          }
          const store = database.stores.get(requested);
          // i18n-ignore-next-line: a test fake's own error, never shown to a person
          if (!store) throw new Error(`no store ${requested}`);
          const run = (work: () => unknown, write: boolean) => {
            const req = request();
            pending.push(() => {
              if (write && (mode !== "readwrite" || failing.has(`${name}/${requested}`))) {
                // i18n-ignore-next-line: a test fake's own error, never shown to a person
                req.error = new Error("write refused");
                tx.error = req.error;
                req.onerror?.();
                return;
              }
              req.result = work();
              req.onsuccess?.();
            });
            return req;
          };
          return {
            get: (key: unknown) => run(() => store.rows.get(key), false),
            getAll: () => run(() => [...store.rows.values()], false),
            count: () => run(() => store.rows.size, false),
            put: (row: Row) =>
              run(() => {
                store.rows.set(row[store.keyPath], row);
                return row[store.keyPath];
              }, true),
            delete: (key: unknown) => run(() => store.rows.delete(key), true),
          };
        },
      };
      setTimeout(() => {
        for (const step of pending) step();
        if (tx.error) {
          tx.onerror?.();
        } else {
          tx.oncomplete?.();
        }
      }, 0);
      return tx;
    };
    return {
      objectStoreNames: { contains: (store: string) => database.stores.has(store) },
      createObjectStore: (store: string, options: { keyPath: string }) => {
        database.stores.set(store, { keyPath: options.keyPath, rows: new Map() });
      },
      transaction,
      close: () => undefined,
    } as unknown as IDBDatabase;
  }

  const factory = {
    open(name: string) {
      const req = request() as Handlers & { onupgradeneeded: (() => void) | null };
      req.onupgradeneeded = null;
      setTimeout(() => {
        let database = databases.get(name);
        const created = database === undefined;
        if (!database) {
          database = { stores: new Map() };
          databases.set(name, database);
        }
        req.result = connection(name, database);
        if (created) req.onupgradeneeded?.();
        req.onsuccess?.();
      }, 0);
      return req;
    },
    databases: async () => [...databases.keys()].map((name) => ({ name, version: 1 })),
    deleteDatabase(name: string) {
      databases.delete(name);
      return request();
    },
  } as unknown as IDBFactory;

  return {
    factory,
    databases,
    failWrites: (name, store) => failing.add(`${name}/${store}`),
    rows: (name, store) => databases.get(name)?.stores.get(store)?.rows,
  };
}
