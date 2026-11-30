import { ApolloServerPluginLandingPageLocalDefault } from '@apollo/server/plugin/landingPage/default';
import type { ApolloDriverConfig } from '@nestjs/apollo';
import { Logger } from '@nestjs/common';
import type { BuildSchemaOptions } from '@nestjs/graphql';
import {
  ErrorCode,
  isMaintenanceEnabled,
  MAINTENANCE_SWITCH_FAULT_LOG_INTERVAL_MS,
  type MaintenanceModeSwitch,
  maintenanceProblem,
} from '@platform/common';
import type { AppConfig, GraphqlConfig } from '@platform/config';
import { createClientIpResolver } from '@platform/redis';
import { type DocumentNode, GraphQLError, parse } from 'graphql';
import { throttle } from 'lodash-es';
import type { GraphqlWsAuthHandlers } from './auth/subscription-auth.js';
import { isWsContext } from './context/gql-context.js';
import {
  buildWsRequest,
  createGraphqlContext,
  createGraphqlWsConnectionSignals,
} from './context/graphql-context.factory.js';
import { formatExecutionResult, formatGraphqlError } from './errors/format-graphql-error.js';
import type { DataLoaderRegistry } from './loaders/data-loader.registry.js';
import { GRAPHQL_SCALAR_RESOLVERS } from './scalars/index.js';
import type { SubscriptionGuardRef } from './subscriptions/subscription-guard.js';

/** graphql-ws clients must send `connection_init` within this window, or the socket is closed. */
export const GRAPHQL_WS_INIT_TIMEOUT_MS = 10_000;

/** The close graphql-ws sends when `onConnect` refuses a connection (`CloseCode.Forbidden`). */
const GRAPHQL_WS_CLOSE_FORBIDDEN = { code: 4403, reason: 'Forbidden' } as const;

export interface ApolloConfigDeps {
  graphql: GraphqlConfig;
  app: AppConfig;
  loaders: DataLoaderRegistry;
  wsAuth: GraphqlWsAuthHandlers;
  buildSchemaOptions?: BuildSchemaOptions | undefined;
  /** Filled at bootstrap with the graphql-ws complexity + cost check (C-6); unset → no check. */
  subscriptionGuard?: SubscriptionGuardRef | undefined;
  /**
   * The maintenance switch the HTTP middleware reads (`AppGraphqlModule` passes the app's
   * `MAINTENANCE_MODE`, read at run time): on, graphql-ws refuses new connections and operations
   * and closes a connection at its next event. A function is read at every check; one that
   * throws reads on (fails closed) and is logged at most once per
   * `MAINTENANCE_SWITCH_FAULT_LOG_INTERVAL_MS`, as `createMaintenanceModeReader` does. Unset → off.
   */
  maintenanceMode?: MaintenanceModeSwitch | undefined;
}

/**
 * The Apollo driver options, as a pure function of config, so the effective configuration is
 * testable without booting Nest:
 * - **Sandbox** (`GRAPHQL_SANDBOX`, default outside production) uses Apollo Sandbox instead of
 *   Nest's default GraphiQL page. Otherwise there is no landing page at all: GET /graphql without
 *   a query returns 400, and no Apollo CDN assets are served.
 * - **CSRF prevention**: GET or simple requests need `content-type: application/json` or the
 *   `apollo-require-preflight` header.
 * - **Introspection** follows `GRAPHQL_INTROSPECTION`.
 * - **Schema**: code-first, written to `GRAPHQL_SCHEMA_FILE` when set, else kept in memory
 *   (containers usually have read-only filesystems).
 * - **Subscriptions**: graphql-ws on the same path, authenticated once per connection. With
 *   maintenance mode on, `onConnect` closes the connection (4403) and `onSubscribe` answers a
 *   `SERVICE_UNAVAILABLE` error, like the 503 REST clients get; a subscription opened before
 *   maintenance began is closed (4403, as a refused `onConnect`) at its next event, which is not
 *   delivered. An idle connection stays open until its next event or operation, or its token's
 *   expiry. A switch function that throws reads on (the same 4403 and error, logged), never a
 *   4500 close.
 * - **Context**: a fresh set of DataLoaders per operation; over graphql-ws also the connection's
 *   `connectionSignal`, aborted when its socket closes.
 * - **Errors**: `formatGraphqlError`, for HTTP results and for subscription events (graphql-ws
 *   `onNext`). Internal details are hidden in production.
 */
export function createApolloDriverConfig(deps: ApolloConfigDeps): ApolloDriverConfig {
  const { graphql, app, loaders, wsAuth } = deps;
  const exposeInternal = !app.isProduction;
  const formatError = formatGraphqlError({ exposeInternal });
  const clientIp = createClientIpResolver(app.trustProxy);
  const connections = createGraphqlWsConnectionSignals();
  const maintenanceOn = failClosedMaintenanceRead(deps.maintenanceMode);
  return {
    path: graphql.path,
    autoSchemaFile: graphql.schemaFile ?? true,
    sortSchema: true,
    buildSchemaOptions: { dateScalarMode: 'isoDate', ...deps.buildSchemaOptions },
    introspection: graphql.introspection,
    graphiql: false,
    plugins: graphql.sandbox
      ? [ApolloServerPluginLandingPageLocalDefault({ embed: true, includeCookies: false })]
      : [],
    csrfPrevention: true,
    cache: 'bounded',
    includeStacktraceInErrorResponses: exposeInternal,
    formatError,
    resolvers: { ...GRAPHQL_SCALAR_RESOLVERS },
    // Scalars that no field uses must not fail boot ("UUID defined in resolvers, but not in schema").
    resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
    context: createGraphqlContext(loaders, clientIp, connections),
    subscriptions: {
      'graphql-ws': {
        path: graphql.path,
        connectionInitWaitTimeout: GRAPHQL_WS_INIT_TIMEOUT_MS,
        // Nest types `ctx.extra` as unknown; graphql-ws/use/ws supplies `{ socket, request }`.
        onConnect: (ctx) => {
          if (!isWsContext(ctx) || maintenanceOn()) return false;
          connections.open(ctx);
          return wsAuth.onConnect(ctx);
        },
        onClose: (ctx) => {
          if (!isWsContext(ctx)) return;
          connections.close(ctx);
          wsAuth.onClose(ctx);
        },
        // Apollo plugins never see graphql-ws operations: run the same complexity check and the
        // per-operation cost budget here. Returning errors rejects the subscription.
        onSubscribe: async (ctx, _id, payload) => {
          // A connection opened before maintenance began may still subscribe: refuse it too.
          if (maintenanceOn()) return [maintenanceError()];
          if (!isWsContext(ctx) || deps.subscriptionGuard === undefined) return undefined;
          let document: DocumentNode;
          try {
            document = parse(payload.query);
          } catch {
            return undefined; // graphql-ws reports the syntax error itself
          }
          const req = buildWsRequest(ctx, clientIp);
          return deps.subscriptionGuard.run({
            document,
            operationName: payload.operationName,
            variables: payload.variables ?? undefined,
            user: req.user,
            ip: req.ip,
          });
        },
        // Same error format (and internals hiding) for subscription events as for HTTP.
        onNext: (ctx, _id, _payload, _args, result) => {
          if (maintenanceOn()) {
            closeForMaintenance(ctx);
            return undefined;
          }
          return formatExecutionResult(result, formatError);
        },
      },
    },
  };
}

const maintenanceLogger = new Logger('MaintenanceMode');

/**
 * Reads `mode` at every call, failing closed like `createMaintenanceModeReader`: a function that
 * throws reads on, so graphql-ws refuses the connection (4403) instead of closing it with 4500,
 * and the fault is logged at most once per `MAINTENANCE_SWITCH_FAULT_LOG_INTERVAL_MS`.
 */
function failClosedMaintenanceRead(mode: MaintenanceModeSwitch | undefined): () => boolean {
  const reportFault = throttle(
    (error: unknown): void => {
      const reason = error instanceof Error ? error.message : String(error);
      maintenanceLogger.error(
        `Maintenance switch unreadable, refusing WebSocket traffic as in maintenance: ${reason}`,
        error instanceof Error ? error.stack : undefined,
      );
    },
    MAINTENANCE_SWITCH_FAULT_LOG_INTERVAL_MS,
    { trailing: false },
  );
  return () => {
    try {
      return isMaintenanceEnabled(mode);
    } catch (error) {
      reportFault(error);
      return true;
    }
  };
}

/**
 * Ends a connection whose subscription has an event to send while maintenance is on, with the
 * close a refused `onConnect` gets. graphql-ws then sends nothing: its `ws` socket is no longer
 * open. Without a socket to close (not a graphql-ws context), throwing makes graphql-ws close the
 * connection itself before the event is sent.
 */
function closeForMaintenance(ctx: unknown): void {
  const socket = isWsContext(ctx) ? ctx.extra.socket : undefined;
  if (socket === undefined) throw maintenanceError();
  socket.close(GRAPHQL_WS_CLOSE_FORBIDDEN.code, GRAPHQL_WS_CLOSE_FORBIDDEN.reason);
}

/** The graphql-ws twin of the 503 problem: the same detail, `extensions.code` SERVICE_UNAVAILABLE. */
function maintenanceError(): GraphQLError {
  const problem = maintenanceProblem();
  return new GraphQLError(problem.detail ?? problem.title, {
    extensions: { code: ErrorCode.SERVICE_UNAVAILABLE, status: problem.status },
  });
}
