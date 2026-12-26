import migrations from "./statements.js";

export default {
  async test(_controller, { DB }) {
    await DB.prepare("CREATE TABLE IF NOT EXISTS davora_migrations (name TEXT PRIMARY KEY)").run();
    const applied = (await DB.prepare("SELECT name FROM davora_migrations ORDER BY name").all())
      .results;
    if (!migrations.length || applied.some(({ name }, i) => migrations[i]?.name !== name))
      throw Error("Unexpected migration history");
    for (const { name, statements } of migrations.slice(applied.length)) {
      await DB.batch([
        ...statements.map((sql) => DB.prepare(sql)),
        DB.prepare("INSERT INTO davora_migrations(name) VALUES(?)").bind(name),
      ]);
      console.log("Applied", name);
    }
  },
};
