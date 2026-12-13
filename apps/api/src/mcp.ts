import 'reflect-metadata';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  Controller, Delete, Get, Module, Post, Req, Res, ServiceUnavailableException,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { checkDatabase } from '@suzubase/db';
import { AppSchemaService } from './app-schema';
import { AuthorizationService } from './authorization';
import { CommentService } from './comments';
import { CustomizationService } from './customization';
import { CustomizationGovernanceService } from './customization-governance';
import { ExternalDataService } from './external-apps';
import { FeatureGateService } from './feature-gates';
import { FileService } from './files';
import { GlobalSearchService } from './global-search';
import { IpPolicyService } from './ip-policy';
import { McpAuthService } from './mcp-auth';
import { MCP_TOOLS, executeMcpTool, type McpServices } from './mcp-tools';
import { NotificationPlanner } from './notification-planner';
import { RecordQueryService } from './record-query';
import { RecordService } from './records';
import { SpaceTemplatesService } from './space-templates';
import { SpacesService } from './spaces';
import { WorkflowDefinitionService } from './workflow-definitions';
import { WorkflowRuntimeService } from './workflow-runtime';
import { WindowLimiter } from './window-limiter';

// J3: the MCP gateway process -- the api package's third entry point
// (main.ts / worker.ts / mcp.ts). A separate process on purpose
// (brief option B): the new external surface gets its own failure
// radius, while the service layer is shared with the REST surface
// exactly like worker.ts shares it. Stateless Streamable HTTP: every
// POST builds a short-lived McpServer whose tool handlers close over
// the authenticated principal; grading, rate limiting and audit live
// in executeMcpTool (mcp-tools.ts).

@Controller()
class McpHealthController {
  @Get('health')
  async health() {
    try {
      await checkDatabase();
      return { status: 'ok', database: 'connected' };
    } catch {
      throw new ServiceUnavailableException('Database unavailable');
    }
  }
}

// Structural views of the Fastify req/res pair (the fastify package is
// a transitive dependency of the platform adapter; its types are not
// part of this package's own dependency surface).
interface McpHttpRequest {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  raw: unknown;
  body?: unknown;
}
interface McpHttpReply {
  raw: unknown;
  status(code: number): McpHttpReply;
  send(payload: unknown): unknown;
}

@Controller()
class McpController {
  private readonly limiter = new WindowLimiter();

  constructor(
    private readonly auth: McpAuthService,
    private readonly schema: AppSchemaService,
    private readonly records: RecordService,
    private readonly comments: CommentService,
    private readonly files: FileService,
    private readonly search: GlobalSearchService,
    private readonly customization: CustomizationService,
    private readonly workflowDefinitions: WorkflowDefinitionService,
    private readonly workflowRuntime: WorkflowRuntimeService,
    private readonly spaces: SpacesService,
    private readonly spaceTemplates: SpaceTemplatesService,
  ) {}

  private services(): McpServices {
    return {
      schema: this.schema, records: this.records, comments: this.comments,
      files: this.files, search: this.search, customization: this.customization,
      workflowDefinitions: this.workflowDefinitions, workflowRuntime: this.workflowRuntime,
      spaces: this.spaces, spaceTemplates: this.spaceTemplates,
    };
  }

  @Post('mcp')
  async handle(@Req() request: McpHttpRequest, @Res() reply: McpHttpReply) {
    const auth = await this.auth.authenticate(request);
    if (!auth.ok) {
      reply.status(auth.status).send({
        jsonrpc: '2.0',
        error: { code: -32001, message: auth.status === 404 ? 'Not found' : 'Unauthorized' },
        id: null,
      });
      return;
    }
    const principal = auth.principal;
    const services = this.services();
    const server = new McpServer(
      { name: 'suzubase-mcp', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    for (const def of MCP_TOOLS) {
      server.registerTool(def.name, {
        description: def.description,
        inputSchema: def.inputSchema,
        annotations: def.annotations,
      }, async (args: Record<string, unknown>) =>
        executeMcpTool(services, this.limiter, principal, def, args ?? {}));
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      await transport.handleRequest(request.raw as never, reply.raw as never, request.body);
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  }

  @Get('mcp')
  methodNotAllowed(@Res() reply: McpHttpReply) {
    reply.status(405).send({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed: this gateway is stateless and offers no server-initiated stream' },
      id: null,
    });
  }

  @Delete('mcp')
  deleteNotAllowed(@Res() reply: McpHttpReply) {
    reply.status(405).send({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed: this gateway is stateless and has no sessions to terminate' },
      id: null,
    });
  }
}

@Module({
  controllers: [McpHealthController, McpController],
  providers: [
    AuthorizationService, AppSchemaService, RecordQueryService, ExternalDataService,
    FileService, NotificationPlanner, RecordService, CommentService, CustomizationService,
    CustomizationGovernanceService,
    WorkflowDefinitionService, WorkflowRuntimeService, SpacesService, SpaceTemplatesService,
    GlobalSearchService, FeatureGateService, IpPolicyService, McpAuthService,
  ],
})
class McpModule {}

async function bootstrap() {
  const app = await NestFactory.create<NestFastifyApplication>(
    McpModule, new FastifyAdapter({ bodyLimit: 16 * 1024 * 1024 }),
  );
  const port = Number(process.env.PORT ?? 3001);
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    const hard = setTimeout(() => process.exit(1), 10_000);
    hard.unref();
    app.close()
      .then(() => { clearTimeout(hard); process.exit(0); })
      .catch(() => process.exit(1));
    void signal;
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  await app.listen(port, '0.0.0.0');
  console.log(`SuzuBase MCP gateway listening on ${port}`);
}

void bootstrap();
