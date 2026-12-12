/**
 * Settings the worker reads. `builduo dev` and `builduo self-host` provide them; your tools read
 * them through `ctx` (ctx.db, ctx.secrets…), never directly.
 */
interface CloudflareBindings {
  /** The app's D1 database (ctx.db). */
  DB?: D1Database;
}
