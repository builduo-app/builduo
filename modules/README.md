# Buildee Module Repository

Pre-built modules for the Buildee framework. Install any module into your project with a single command.

## Available Modules

| Module | Description |
|--------|-------------|
| `telegram` | Telegram Bot API — receive webhooks, send messages, and manage webhook configuration |
| `browser-scraper` | AI-powered web scraping helpers (Stagehand + Browser Rendering + Workers AI) — library only, no services |
| `discord` | Discord webhook integration — send messages and create forum threads via Discord webhooks |

Third-party APIs that need the end user's own account (Google, Notion, Slack, GitHub, ...) are not modules: tools reach them through OpenConnector's per-user OAuth (`ctx.oomol`).

## Usage

From your Buildee project directory:

```bash
# List available modules
pnpm repo:list

# Install a module
pnpm repo:install telegram
```

## Creating a Module for the Repository

Each module lives in its own directory under `modules/` and must include a `manifest.json`:

```
modules/
  my-module/
    manifest.json          # Module metadata + dependencies
    module.config.ts       # Standard Buildee module config
    schemas/
      db.ts                # Drizzle schema (if needed)
    services/
      my-service.ts        # Service files
```

### manifest.json

```json
{
  "name": "my-module",
  "description": "What this module does",
  "version": "1.0.0",
  "author": "Your Name",
  "dependencies": {
    "some-package": "^1.0.0"
  },
  "env": [
    {
      "name": "MY_API_KEY",
      "type": "secret",
      "description": "API key for the service",
      "required": true
    }
  ],
  "wrangler": {}
}
```

The `dependencies` field lists npm packages the module needs — the install script adds them to your `package.json`.

The `env` field documents required environment variables. These are also declared in the module config for runtime validation.

The `wrangler` field can contain additional wrangler.jsonc bindings the module needs (KV namespaces, R2 buckets, etc.).
