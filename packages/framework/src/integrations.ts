/**
 * OpenConnector integrations client for generated workers (D29).
 *
 * An app's tools use the accounts its editors connected to the project in Builduo, whoever calls
 * the tool. Builduo sets three worker secrets: the OpenConnector URL, the project's runtime token
 * (scoped to exactly the project's connections) and the project's connection name. The framework
 * builds `ctx.oomol` from them for every call — MCP, API, cron and queue — so handler code never
 * constructs a client or chooses an account.
 *
 * Only when the app is connected to Builduo (BUILDUO_CONNECTED, see platform.ts); a self-hosted
 * app never calls OpenConnector on its own.
 *
 * Required env (all three, else ctx.oomol is undefined):
 *   - OPEN_CONNECTOR_URL — base URL of the OpenConnector instance
 *   - OPEN_CONNECTOR_TOKEN — the project's runtime token
 *   - OPEN_CONNECTOR_CONNECTION — the project's connection name (`p<project id>`)
 */

import { OpenConnector } from "@oomol-lab/connector";

export interface IntegrationsEnv {
  OPEN_CONNECTOR_URL?: string;
  OPEN_CONNECTOR_TOKEN?: string;
  OPEN_CONNECTOR_CONNECTION?: string;
}

export type IntegrationsClient = OpenConnector;

/** The project's integrations client, or undefined when the project has no connected accounts. */
export function createIntegrationsClient(env: IntegrationsEnv): IntegrationsClient | undefined {
  const { OPEN_CONNECTOR_URL: baseUrl, OPEN_CONNECTOR_TOKEN: runtimeToken, OPEN_CONNECTOR_CONNECTION: connectionName } = env;
  if (!baseUrl || !runtimeToken || !connectionName) return undefined;
  // Late-bound fetch: the library otherwise keeps the global it saw at import time
  return new OpenConnector({ baseUrl, runtimeToken, connectionName, fetch: (input, init) => fetch(input, init) });
}
