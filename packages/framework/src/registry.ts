import type {
  ModuleConfig,
  ServiceDefinition,
  EnvDeclaration,
} from "./types.js";

/** Result of environment validation */
export interface ValidationResult {
  success: boolean;
  errors: { variable: string; module: string; message: string }[];
}

/**
 * Central registry that discovers modules, aggregates their metadata,
 * and provides filtered access to services by exposure type.
 */
export class ModuleRegistry {
  private modules: Map<string, ModuleConfig> = new Map();
  private services: Map<string, ServiceDefinition> = new Map();
  private drizzleSchemas: Record<string, unknown> = {};

  /** Register a module and index all its services by qualified ID */
  register(config: ModuleConfig): void {
    this.modules.set(config.name, config);

    for (const service of config.services) {
      const serviceName = deriveServiceName(service);
      const qualifiedId = `${config.name}.${serviceName}`;
      this.services.set(qualifiedId, service);
    }
  }

  /** Get all registered modules */
  getModules(): Map<string, ModuleConfig> {
    return this.modules;
  }

  /** Get all registered services */
  getServices(): Map<string, ServiceDefinition> {
    return this.services;
  }

  /** Get services exposed as API endpoints */
  getApiServices(): ServiceDefinition[] {
    return [...this.services.values()].filter((s) => s.exposure.api != null);
  }

  /** Get API services with their parent module name */
  getApiServicesWithModule(): { module: string; service: ServiceDefinition }[] {
    return [...this.services.entries()]
      .filter(([, s]) => s.exposure.api != null)
      .map(([qualifiedId, service]) => ({
        module: qualifiedId.split(".")[0],
        service,
      }));
  }

  /** Get services exposed as MCP tools */
  getMcpServices(): ServiceDefinition[] {
    return [...this.services.values()].filter((s) => s.exposure.mcp != null);
  }

  /** Get services exposed as scheduled (cron) tasks */
  getScheduledServices(): ServiceDefinition[] {
    return [...this.services.values()].filter(
      (s) => s.exposure.schedule != null,
    );
  }

  /** Get services exposed as queue workers */
  getQueueServices(): ServiceDefinition[] {
    return [...this.services.values()].filter((s) => s.exposure.queue != null);
  }

  /**
   * Validate that all required env vars declared by registered modules
   * are present in the runtime environment.
   */
  validateEnv(env: Record<string, unknown>): ValidationResult {
    const errors: ValidationResult["errors"] = [];

    for (const [, moduleConfig] of this.modules) {
      for (const decl of moduleConfig.env) {
        if (
          decl.required &&
          (env[decl.name] === undefined || env[decl.name] === null)
        ) {
          errors.push({
            variable: decl.name,
            module: moduleConfig.name,
            message: `Missing required environment variable "${decl.name}" declared by module "${moduleConfig.name}"`,
          });
        }
      }
    }

    return { success: errors.length === 0, errors };
  }

  /** Aggregate all env declarations across registered modules */
  getAggregatedEnvDeclarations(): EnvDeclaration[] {
    const declarations: EnvDeclaration[] = [];
    for (const [, moduleConfig] of this.modules) {
      declarations.push(...moduleConfig.env);
    }
    return declarations;
  }

  /** Store Drizzle schemas for a module (called during module registration or externally) */
  setDrizzleSchemas(moduleName: string, schemas: Record<string, unknown>): void {
    Object.assign(this.drizzleSchemas, { [moduleName]: schemas });
  }

  /** Get all Drizzle schemas across modules */
  getDrizzleSchemas(): Record<string, unknown> {
    return this.drizzleSchemas;
  }
}

/**
 * Derive a human-readable service name from a ServiceDefinition.
 * Priority: mcp.name > api.path > queue.name > "service-<index>"
 */
function deriveServiceName(service: ServiceDefinition): string {
  if (service.exposure.mcp) {
    return service.exposure.mcp.name;
  }
  if (service.exposure.api) {
    // Turn "POST /api/tasks" into "post-api-tasks"
    const method = service.exposure.api.method.toLowerCase();
    return `${method}-${service.exposure.api.path.replace(/^\//, "").replace(/\//g, "-")}`;
  }
  if (service.exposure.queue) {
    return service.exposure.queue.name;
  }
  if (service.exposure.schedule) {
    return `scheduled-${service.exposure.schedule.cron.replace(/\s+/g, "-")}`;
  }
  return `service-${Date.now()}`;
}
