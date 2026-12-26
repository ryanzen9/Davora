// Runs only against the disposable volume created by test-management-https.
export default {
  async test(_controller, { DB, FILES }) {
    const id = crypto.randomUUID();
    // The first statement creates a user, root and usage row. The second
    // must hit the quota trigger and roll the entire batch back.
    try {
      await DB.batch([
        DB.prepare("INSERT INTO users(id,username,quota_bytes) VALUES(?,?,0)").bind(id, id),
        DB.prepare(
          "INSERT INTO dav_resources(id,user_id,parent_id,path,kind,object_key,size,created_at,modified_at,version) SELECT ?,user_id,id,'/file','file',?,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'v1' FROM dav_resources WHERE user_id=? AND path='/'",
        ).bind(id, id, id),
      ]);
      throw Error("quota trigger did not abort");
    } catch (error) {
      if (!String(error).includes("DAVORA_QUOTA_EXCEEDED")) throw error;
    }
    if (await DB.prepare("SELECT id FROM users WHERE id=?").bind(id).first())
      throw Error("batch did not roll back");

    const { readable, writable } = new FixedLengthStream(6);
    await Promise.all([
      FILES.put(id, readable, { httpMetadata: { contentType: "text/plain" } }),
      new Response("abcdef").body.pipeTo(writable),
    ]);
    const object = await FILES.get(id, { range: { offset: 2, length: 3 } });
    if (object?.httpMetadata.contentType !== "text/plain" || (await object.text()) !== "cde")
      throw Error("R2 metadata or range mismatch");
    await FILES.delete(id);
    if (await FILES.head(id)) throw Error("R2 delete failed");
  },
};
