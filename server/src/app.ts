import {
  type ArgumentsHost,
  Body,
  type CanActivate,
  Catch,
  Controller,
  createParamDecorator,
  Delete,
  type ExecutionContext,
  type ExceptionFilter,
  type OnApplicationShutdown,
  Get,
  HttpCode,
  Module,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { APP_FILTER, NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { Request, Response } from "express";
import * as admin from "./admin";
import * as auth from "./auth";
import { capture } from "./capture";
import type { Ctx } from "./db";
import * as dedupe from "./dedupe";
import { toHttp } from "./errors";
import { mcpServer } from "./mcp";
import * as docs from "./documents";
import * as mem from "./memories";
import * as play from "./playground";
import { context, recall } from "./recall";
import * as kg from "./knowledge";
import { closeGraph } from "./knowledge/graph";
import { stopKnowledgeWorker } from "./knowledge/worker";
import { stopDocumentWorker } from "./documents";
import { stopGraphSync } from "./knowledge/sync";
import * as oauth from "./oauth";

class AuthGuard implements CanActivate {
  async canActivate(ec: ExecutionContext) {
    const req = ec.switchToHttp().getRequest<Request>();
    const mcp = req.path === "/mcp" || req.path.startsWith("/mcp/");
    // MCP clients discover the OAuth server from this header on a 401 (MCP authorization spec).
    if (mcp)
      ec.switchToHttp().getResponse<Response>().setHeader("WWW-Authenticate", `Bearer resource_metadata="${oauth.issuer(req)}/.well-known/oauth-protected-resource"`);
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    const ctx = token && (await admin.authenticate(token));
    // An OAuth access token was granted to an app for memory over MCP, not for the rest of the API.
    if (!ctx || (ctx.kind === "oauth" && !mcp)) throw new UnauthorizedException("Missing or invalid API token");
    (req as Request & { ctx: Ctx }).ctx = ctx;
    return true;
  }
}
const Caller = createParamDecorator((_: unknown, ec: ExecutionContext): Ctx => ec.switchToHttp().getRequest().ctx);

@Controller()
class HealthController {
  @Get("health")
  health() {
    return { ok: true };
  }
}

/** Dashboard login. No guard: these create credentials. */
@Controller("v1/auth")
class AuthController {
  @Post("login") @HttpCode(200) login(@Body() b: unknown) { return auth.login(b); }
  @Get("options") options() { return auth.options(); }
  @Post("signup") @HttpCode(202) signup(@Body() b: unknown) { return auth.signup(b); }
  @Post("forgot") @HttpCode(202) forgot(@Body() b: unknown) { return auth.forgotPassword(b); }
  @Get("invite/:token") invite(@Param("token") t: string) { return auth.inviteInfo(t); }
  @Post("invite") @HttpCode(200) accept(@Body() b: unknown) { return auth.acceptInvite(b); }
}

/** OAuth for MCP clients that can't take a pasted token (ChatGPT, grok.com, Claude.ai). */
@Controller()
class OAuthController {
  @Get([".well-known/oauth-protected-resource", ".well-known/oauth-protected-resource/mcp"])
  resource(@Req() req: Request) { return oauth.protectedResource(req); }
  @Get([".well-known/oauth-authorization-server", ".well-known/oauth-authorization-server/mcp", ".well-known/openid-configuration"])
  server(@Req() req: Request) { return oauth.authorizationServer(req); }

  @Post("oauth/register") @HttpCode(201) register(@Body() b: unknown, @Res() res: Response) {
    return oauthReply(res, () => oauth.register(b), 201);
  }
  @Get("oauth/authorize") async authorize(@Req() req: Request, @Query() q: Record<string, string>, @Res() res: Response) {
    const r = await oauth.authorize(req, q);
    if ("redirect" in r) return res.redirect(302, r.redirect);
    res.status(400).type("text/plain").send(`This app's sign-in request is invalid: ${r.error}`);
  }
  @Post("oauth/token") @HttpCode(200) token(@Req() req: Request, @Body() b: Record<string, string>, @Res() res: Response) {
    return oauthReply(res, () => oauth.token(req, b ?? {}), 200);
  }
}

/** RFC 6749 error bodies for the token and registration endpoints; never cached. */
async function oauthReply(res: Response, fn: () => Promise<unknown>, status: number) {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.status(status).json(await fn());
  } catch (e) {
    if (e instanceof oauth.OAuthError) return void res.status(e.status).json({ error: e.error, error_description: e.description });
    const [code, message] = toHttp(e);
    res.status(code).json({ error: "server_error", error_description: message });
  }
}

@Controller("v1")
@UseGuards(AuthGuard)
class MemoryController {
  @Get("me") me(@Caller() c: Ctx) { return admin.me(c); }
  @Post("auth/logout") @HttpCode(200) logout(@Caller() c: Ctx) { return auth.logout(c); }
  @Post("auth/switch") @HttpCode(200) switchOrg(@Caller() c: Ctx, @Body() b: unknown) { return auth.switchOrg(c, b); }
  @Put("auth/password") password(@Caller() c: Ctx, @Body() b: unknown) { return auth.changePassword(c, b); }

  @Get("orgs") orgs(@Caller() c: Ctx) { return auth.listOrgs(c); }
  @Post("orgs") createOrg(@Caller() c: Ctx, @Body() b: unknown) { return auth.createOrg(c, b); }
  @Patch("org") renameOrg(@Caller() c: Ctx, @Body() b: unknown) { return auth.renameOrg(c, b); }
  @Delete("org") deleteOrg(@Caller() c: Ctx, @Body() b: unknown) { return auth.deleteOrg(c, b); }

  @Get("projects") projects(@Caller() c: Ctx) { return admin.listProjects(c); }
  @Get("projects/:project") project(@Caller() c: Ctx, @Param("project") p: string) { return admin.getProject(c, p); }

  @Get("spaces") spaces(@Caller() c: Ctx) { return mem.listSpaces(c); }
  @Get("memories") list(@Caller() c: Ctx, @Query() q: unknown) { return mem.list(c, q); }
  @Post("memories") save(@Caller() c: Ctx, @Body() b: unknown) { return mem.save(c, b); }
  @Get("inbox") inbox(@Caller() c: Ctx) { return mem.inbox(c); }
  @Post("memories/:id/approve") @HttpCode(200) approve(@Caller() c: Ctx, @Param("id") id: string, @Body() b: unknown) { return mem.approve(c, id, b); }

  // For agent plugins (hooks).
  @Get("context") context(@Caller() c: Ctx, @Query() q: unknown) { return context(c, q); }
  @Post("capture") @HttpCode(202) capture(@Caller() c: Ctx, @Body() b: unknown) { return capture(c, b); }
  @Get("memories/search") async search(@Caller() c: Ctx, @Query() q: Record<string, string>) { return (await recall(c, { ...q, query: q.q })).hits; }
  // Duplicates already stored: found, then merged or kept by a person (never deleted; separate undoes it).
  @Get("memories/duplicates") dups(@Caller() c: Ctx) { return dedupe.duplicates(c); }
  @Post("memories/duplicates/merge") @HttpCode(200) dupMerge(@Caller() c: Ctx, @Body() b: unknown) { return dedupe.merge(c, b); }
  @Post("memories/duplicates/dismiss") @HttpCode(200) dupDismiss(@Caller() c: Ctx, @Body() b: unknown) { return dedupe.dismiss(c, b); }
  @Post("memories/:id/separate") @HttpCode(200) dupSeparate(@Caller() c: Ctx, @Param("id") id: string) { return dedupe.separate(c, id); }
  @Get("memories/:id") get(@Caller() c: Ctx, @Param("id") id: string) { return mem.get(c, id); }
  @Put("memories/:id") update(@Caller() c: Ctx, @Param("id") id: string, @Body() b: unknown) { return mem.update(c, id, b); }
  @Delete("memories/:id") forget(@Caller() c: Ctx, @Param("id") id: string) { return mem.forget(c, id); }

  // Playground: questions about your memories, answered by an AI model (your key, or the free model).
  @Get("playground/options") pgOptions() { return play.options(); }
  @Post("playground/models") @HttpCode(200) pgModels(@Body() b: unknown) { return play.models(b); }
  @Post("playground/chat") @HttpCode(200) pgChat(@Caller() c: Ctx, @Body() b: unknown) { return play.chat(c, b); }

  // Document import: the file is the request body (application/octet-stream); the rest is in the query.
  @Post("documents") @HttpCode(202) docUpload(@Caller() c: Ctx, @Query() q: Record<string, string>, @Body() b: unknown) { return docs.upload(c, q, b); }
  @Get("documents") docList(@Caller() c: Ctx) { return docs.list(c); }
  @Get("documents/:id") docGet(@Caller() c: Ctx, @Param("id") id: string) { return docs.get(c, id); }

  // Knowledge graph (FalkorDB): hybrid graph retrieval, claim history, documents. 503 when not enabled.
  @Get("knowledge/status") kgStatus(@Caller() c: Ctx) { return kg.status(c); }
  @Get("knowledge/search") kgSearch(@Caller() c: Ctx, @Query() q: Record<string, string>) { return kg.search(c, { ...q, query: q.q }); }
  @Get("knowledge/graph") kgGraph(@Caller() c: Ctx, @Query() q: Record<string, string>) { return kg.graphPicture(c, q); }
  @Get("knowledge/entities") kgEntities(@Caller() c: Ctx, @Query() q: Record<string, string>) { return kg.entities(c, q); }
  @Get("knowledge/entities/:id") kgEntity(@Caller() c: Ctx, @Param("id") id: string, @Query("space") s: string) { return kg.entity(c, id, s); }
  @Get("knowledge/claims/:id/history") kgHistory(@Caller() c: Ctx, @Param("id") id: string, @Query("space") s: string) { return kg.history(c, id, s); }
  @Get("knowledge/sources/:id") kgSource(@Caller() c: Ctx, @Param("id") id: string) { return kg.source(c, id); }
  @Post("knowledge/ingest") @HttpCode(202) kgIngest(@Caller() c: Ctx, @Body() b: unknown) { return kg.ingest(c, b); }
  @Post("knowledge/rebuild") @HttpCode(202) kgRebuild(@Caller() c: Ctx, @Body() b: unknown) { return kg.rebuild(c, b); }

  // Dashboard: OAuth consent and connected apps.
  @Get("oauth/requests/:id") oauthRequest(@Caller() c: Ctx, @Param("id") id: string) { return oauth.describe(c, id); }
  @Post("oauth/requests/:id/approve") @HttpCode(200) oauthApprove(@Caller() c: Ctx, @Param("id") id: string) { return oauth.decide(c, id, true); }
  @Post("oauth/requests/:id/deny") @HttpCode(200) oauthDeny(@Caller() c: Ctx, @Param("id") id: string) { return oauth.decide(c, id, false); }
  @Get("oauth/apps") oauthApps(@Caller() c: Ctx) { return oauth.grants(c); }
  @Delete("oauth/apps/:id") oauthRevoke(@Caller() c: Ctx, @Param("id") id: string) { return oauth.revokeGrant(c, id); }

  @Get("tokens") tokens(@Caller() c: Ctx) { return admin.listTokens(c); }
  @Post("tokens") createToken(@Caller() c: Ctx, @Body() b: unknown) { return admin.createToken(c, b); }
  @Delete("tokens/:id") revokeToken(@Caller() c: Ctx, @Param("id") id: string) { return admin.revokeToken(c, id); }
}

@Controller("v1/admin")
@UseGuards(AuthGuard)
class AdminController {
  @Get("users") users(@Caller() c: Ctx) { return admin.listMembers(c); }
  @Post("users") addUser(@Caller() c: Ctx, @Body() b: unknown) { return admin.addUser(c, b); }
  @Post("users/:email/invite") reinvite(@Caller() c: Ctx, @Param("email") e: string) { return admin.reinvite(c, e); }
  @Delete("users/:email") removeUser(@Caller() c: Ctx, @Param("email") e: string) { return admin.removeUser(c, e); }
  @Get("audit") audit(@Caller() c: Ctx, @Query() q: unknown) { return admin.listAudit(c, q); }

  @Post("projects") createProject(@Caller() c: Ctx, @Body() b: unknown) { return admin.createProject(c, b); }
  @Patch("projects/:project") updateProject(@Caller() c: Ctx, @Param("project") p: string, @Body() b: unknown) {
    return admin.updateProject(c, p, b);
  }
  @Delete("projects/:project") deleteProject(@Caller() c: Ctx, @Param("project") p: string, @Body() b: unknown) {
    return admin.deleteProject(c, p, b);
  }
  @Delete("projects/:project/repositories/:id") removeRepo(@Caller() c: Ctx, @Param("project") p: string, @Param("id") id: string) {
    return admin.removeRepository(c, p, id);
  }
  @Put("projects/:project/members") setMember(@Caller() c: Ctx, @Param("project") p: string, @Body() b: unknown) {
    return admin.setProjectMember(c, p, b);
  }
  @Delete("projects/:project/members/:email") removeMember(@Caller() c: Ctx, @Param("project") p: string, @Param("email") e: string) {
    return admin.removeProjectMember(c, p, e);
  }
  @Post("projects/:project/repositories") addRepo(@Caller() c: Ctx, @Param("project") p: string, @Body() b: unknown) {
    return admin.addRepository(c, p, b);
  }
}

/** Hosted MCP over Streamable HTTP, stateless: a fresh server per request, bound to the token's user. */
@Controller("mcp")
class McpController {
  @Post()
  @UseGuards(AuthGuard)
  async post(@Caller() c: Ctx, @Req() req: Request, @Res() res: Response) {
    const server = mcpServer(c, req.header("x-flashmemory-agent") ?? req.header("x-xgmem-agent") ?? undefined); // x-xgmem-agent: older plugins
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void Promise.allSettled([transport.close(), server.close()]));
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  @Get() @HttpCode(405) get() { return { message: "Use POST (stateless Streamable HTTP)" }; }
}

@Catch()
class ErrorFilter implements ExceptionFilter {
  catch(e: unknown, host: ArgumentsHost) {
    const [statusCode, message] = toHttp(e);
    host.switchToHttp().getResponse<Response>().status(statusCode).json({ statusCode, message });
  }
}

@Module({
  controllers: [HealthController, AuthController, OAuthController, MemoryController, AdminController, McpController],
  providers: [{ provide: APP_FILTER, useClass: ErrorFilter }],
})
class AppModule implements OnApplicationShutdown {
  // app.close() and SIGTERM: stop the knowledge worker and close the FalkorDB connection, so the
  // process can exit (an open socket would keep it alive).
  async onApplicationShutdown() {
    stopKnowledgeWorker();
    stopDocumentWorker();
    stopGraphSync();
    await closeGraph();
  }
}

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ["error", "warn"], bodyParser: false });
  app.useBodyParser("json", { limit: "1mb" }); // capture chunks are capped at 200k characters
  app.useBodyParser("raw", { type: "application/octet-stream", limit: "10mb" }); // document uploads (documents.MAX_BYTES)
  app.useBodyParser("urlencoded", { extended: false, limit: "16kb" }); // OAuth token requests are form-encoded
  // Browser-based MCP clients read discovery documents and call the token endpoint cross-origin.
  app.enableCors({ origin: true, methods: ["GET", "POST"], allowedHeaders: ["authorization", "content-type", "mcp-protocol-version"], exposedHeaders: ["WWW-Authenticate"] });
  app.enableShutdownHooks();
  return app;
}
