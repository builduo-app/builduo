/**
 * Settings the worker reads. `builduo dev` and Builduo's deploy provide them; your tools read
 * them through `ctx` (ctx.db, ctx.secrets…), never directly.
 */
interface CloudflareBindings {
  DATABASE_URL?: string;
}
