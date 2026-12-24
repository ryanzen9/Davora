import { Hono } from "hono";

const app = new Hono<{ Bindings: Env }>();

app.get("/ping", (c) => c.text("pong"));
app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
