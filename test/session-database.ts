export function sessionDatabase(base: { prepare?: (sql: string) => unknown } = {}) {
  const sessions = new Map<string, number>();
  return {
    prepare(sql: string) {
      if (!sql.includes("admin_sessions")) return base.prepare?.(sql);
      let bindings: unknown[] = [];
      return {
        bind(...values: unknown[]) { bindings = values; return this; },
        async first() {
          const expiry = sessions.get(String(bindings[0]));
          return expiry !== undefined && expiry > Number(bindings[1]) ? { token_key: bindings[0] } : null;
        },
        async run() {
          if (sql.startsWith("INSERT")) sessions.set(String(bindings[0]), Number(bindings[1]));
          if (sql.startsWith("DELETE") && sql.includes("token_key")) sessions.delete(String(bindings[0]));
          if (sql.startsWith("DELETE") && sql.includes("expires_at")) {
            for (const [key, expires] of sessions) if (expires <= Number(bindings[0])) sessions.delete(key);
          }
          return { meta: { changes: 1 } };
        },
      };
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
  };
}

