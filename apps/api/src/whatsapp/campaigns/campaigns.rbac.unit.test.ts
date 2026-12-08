/**
 * HTTP-level RBAC check for the campaigns controller. Boots a real Nest HTTP server with the real RolesGuard and
 * the real controller metadata; only the services (database, Meta, queues) are stubs and authentication is a
 * header-driven stand-in for the global JWT guard. Proves the API refuses non-admin roles on its own, so frontend
 * gating is never the only layer.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { CanActivate, ExecutionContext, Injectable, Module, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { NestFactory } from '@nestjs/core';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { UserType } from '../../prisma/client';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { CampaignsController } from './campaigns.controller';
import { CampaignsService } from './campaigns.service';
import { CampaignExportService } from './campaign-export.service';
import { CampaignTemplatesService } from './campaign-templates.service';
import { CampaignConsentService } from './campaign-consent.service';
import { CampaignConfigService } from './campaign-config.service';
import { CampaignWorkerService } from './campaign-worker.service';

/** Stand-in for JwtAuthGuard: no header = 401, otherwise the header is the user's role. */
@Injectable()
class HeaderAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const role = req.headers['x-test-role'];
    if (!role) {
      const { UnauthorizedException } = require('@nestjs/common');
      throw new UnauthorizedException();
    }
    req.user = { id: `user-${role}`, email: 'x@example.test', role };
    return true;
  }
}

/** Any method call on a stub service resolves to an empty object: authorization is what is under test. */
function stub() {
  return new Proxy(
    {},
    {
      get: (_t, prop) => (prop === 'then' ? undefined : () => Promise.resolve({ ok: true })),
    },
  );
}

@Module({
  controllers: [CampaignsController],
  providers: [
    { provide: CampaignsService, useValue: stub() },
    { provide: CampaignExportService, useValue: stub() },
    { provide: CampaignTemplatesService, useValue: stub() },
    { provide: CampaignConsentService, useValue: stub() },
    { provide: CampaignConfigService, useValue: stub() },
    { provide: CampaignWorkerService, useValue: stub() },
    { provide: APP_GUARD, useClass: HeaderAuthGuard },
  ],
})
class RbacTestModule {}

type RouteInfo = { handler: string; method: string; path: string; roles: string[]; superOnly: boolean };

const METHODS: Record<number, string> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.DELETE]: 'DELETE',
};

function routes(): RouteInfo[] {
  const proto = CampaignsController.prototype as unknown as Record<string, unknown>;
  const classRoles: UserType[] = Reflect.getMetadata(ROLES_KEY, CampaignsController) ?? [];
  const out: RouteInfo[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    const fn = proto[name];
    if (typeof fn !== 'function' || name === 'constructor') continue;
    const method = Reflect.getMetadata(METHOD_METADATA, fn);
    if (method === undefined) continue;
    const handlerRoles: UserType[] | undefined = Reflect.getMetadata(ROLES_KEY, fn);
    const roles = (handlerRoles?.length ? handlerRoles : classRoles) as string[];
    const rawPath = String(Reflect.getMetadata(PATH_METADATA, fn) ?? '');
    const path = rawPath
      .replace(':templateId', 'tpl-1')
      .replace(':suppressionId', 'sup-1')
      .replace(':recipientId', 'rec-1')
      .replace(':kind', 'recipients')
      .replace(':id', 'cmp-1');
    out.push({
      handler: name,
      method: METHODS[method],
      path: `/admin/whatsapp-campaigns${path && path !== '/' ? `/${path.replace(/^\//, '')}` : ''}`,
      roles,
      superOnly: roles.length === 1 && roles[0] === UserType.SUPER_ADMIN,
    });
  }
  return out;
}

describe('campaigns controller RBAC (real Nest server, real RolesGuard)', () => {
  let app: INestApplication;
  let base = '';
  const all = routes();

  before(async () => {
    app = await NestFactory.create(RbacTestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    base = base.replace('[::1]', '127.0.0.1').replace('://::1', '://127.0.0.1');
  });
  after(async () => {
    await app.close();
  });

  async function call(route: RouteInfo, role?: string) {
    try {
      const res = await fetch(`${base}${route.path}`, {
        method: route.method,
        headers: { ...(role ? { 'x-test-role': role } : {}), 'content-type': 'application/json' },
        body: route.method === 'GET' || route.method === 'DELETE' ? undefined : '{}',
        signal: AbortSignal.timeout(600),
      });
      await res.arrayBuffer().catch(() => undefined);
      return res.status;
    } catch {
      // Handlers that stream into @Res() never finish against a stub service. Reaching the handler means the
      // guards let the request through; a refusal (401/403) is always answered immediately.
      return 0;
    }
  }

  it('discovers every controller route, none public, all with role metadata', () => {
    assert.ok(all.length >= 30, `expected the full route set, found ${all.length}`);
    const classPublic = Reflect.getMetadata(IS_PUBLIC_KEY, CampaignsController);
    assert.ok(!classPublic);
    for (const r of all) {
      assert.ok(!Reflect.getMetadata(IS_PUBLIC_KEY, (CampaignsController.prototype as any)[r.handler]), `${r.handler} must not be @Public`);
      assert.ok(r.roles.length > 0, `${r.handler} has no role restriction`);
      for (const role of r.roles) assert.ok([UserType.SUPER_ADMIN, UserType.PLATFORM_ADMIN].includes(role as UserType), `${r.handler} allows ${role}`);
    }
  });

  it('pins the Super-Admin-only surface (templates, settings, operations, suppressions)', () => {
    const superOnly = all.filter((r) => r.superOnly).map((r) => r.handler).sort();
    assert.deepEqual(superOnly, [
      'activateTemplate',
      'addSuppression',
      'createTemplate',
      'deactivateTemplate',
      'getSettings',
      'operations',
      'recover',
      'removeSuppression',
      'suppressions',
      'syncTemplate',
      'updateSettings',
      'updateTemplate',
    ]);
  });

  it('401 when unauthenticated, on every route', async () => {
    for (const r of all) assert.equal(await call(r), 401, `${r.method} ${r.path}`);
  });

  it('403 for candidate, employer and platform-operator roles on every route', async () => {
    for (const role of ['CANDIDATE', 'EMPLOYER_ADMIN', 'EMPLOYER_RECRUITER', 'PLATFORM_OPERATOR', 'NOT_A_ROLE']) {
      for (const r of all) assert.equal(await call(r, role), 403, `${role} ${r.method} ${r.path}`);
    }
  });

  it('Admin (PLATFORM_ADMIN): 403 on Super-Admin-only routes, allowed on the rest', async () => {
    for (const r of all) {
      const status = await call(r, 'PLATFORM_ADMIN');
      if (r.superOnly) assert.equal(status, 403, `admin must not reach ${r.method} ${r.path}`);
      else assert.notEqual(status, 403, `admin should reach ${r.method} ${r.path} (got ${status})`);
      assert.notEqual(status, 401);
    }
  });

  it('Super Admin is never refused by the role layer', async () => {
    for (const r of all) {
      const status = await call(r, 'SUPER_ADMIN');
      assert.ok(status !== 401 && status !== 403, `${r.method} ${r.path} -> ${status}`);
    }
  });
});
