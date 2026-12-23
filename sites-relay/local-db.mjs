// Local harness only. Never bundle Node's SQLite driver into the Sites Worker.
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

export function localDB() {
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  return {
    db,
    close:()=>db.close(),
    async batch(statements) {
      // Match D1's ordered, all-or-nothing batch semantics.
      db.exec('BEGIN');
      try {
        const results=statements.map(s=>({success:true,results:s.all()}));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    prepare(sql) {
      const query=db.prepare(sql);
      return {bind(...values) {
        return {
          all:()=>query.all(...values),
          async first() { return query.get(...values) ?? null; },
          async run() { return query.run(...values); },
        };
      }};
    },
  };
}
