import type {
  AuthTokens,
  ListUsersRequest,
  LoginRequest,
  LogoutRequest,
  RefreshTokensRequest,
  RegisterRequest,
  StaffAccessToken,
  StaffSwitchInRequest,
  StaffSwitchOutRequest,
  SwitchTenantRequest,
  User,
  UserPage,
} from '@domain/identity-contracts';
import type { AccessTokenDenylist } from '@platform/auth';
import {
  EntityNotFoundException,
  generateId,
  normalizeTenantRoles,
  type TenantRole,
} from '@platform/common';
import {
  AUDIT_EVENT_TYPES,
  AuthPort,
  EmailAlreadyTakenException,
  InvalidCredentialsException,
  InvalidRefreshTokenException,
  MembershipRevokedException,
  NotPlatformStaffException,
  normalizeEmail,
  TenantAccessDeniedException,
  UsersPort,
} from '../index.js';
import type { TokenIssuer } from '../infrastructure/security/token-issuer.service.js';

/*
 * In-memory stand-ins for identity-service (`AuthPort`, `UsersPort`), bound IN PLACE OF the gRPC
 * adapters (the ports are the seam). They return the same `@domain/identity-contracts` shapes and
 * throw the same DomainExceptions the gRPC adapters map from status codes + error trailers, so the
 * gateway's presentation, guards, filters and caches run exactly as against the real services.
 * Tokens are signed by identity's real `TokenIssuer`, built from the same env as the gateway's
 * verifier: in production identity-service signs them with the shared JWT_ACCESS_SECRET, which is
 * what lets the gateway verify them locally.
 */

interface StoredUser {
  user: User;
  password: string;
}

/** The fake identity-service's state (tests promote users or inspect calls through it). */
export class FakeIdentityState {
  readonly users = new Map<string, StoredUser>();
  readonly calls: string[] = [];
  readonly tenants = new Map<string, { id: string; name: string; personal: boolean }>();
  readonly memberships: {
    tenantId: string;
    userId: string;
    roles: TenantRole[];
    lastActiveAt: number;
    /** `memberships.created_at`: the member's join date. */
    joinedAt: Date;
  }[] = [];
  /** Refresh-token session id → its user and tenant. */
  readonly sessions = new Map<string, { userId: string; tenantId: string }>();
  /** Users holding is_platform_staff. */
  readonly staff = new Set<string>();
  readonly auditEvents: {
    id: string;
    tenantId: string;
    actorId: string | null;
    type: string;
    data: Record<string, unknown>;
  }[] = [];

  grantStaff(userId: string): void {
    this.staff.add(userId);
  }

  membership(tenantId: string, userId: string) {
    return this.memberships.find((m) => m.tenantId === tenantId && m.userId === userId);
  }

  /** Most recently active first. */
  membershipsOf(userId: string) {
    return this.memberships
      .filter((m) => m.userId === userId)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  addMembership(tenantId: string, userId: string, roles: TenantRole[]): void {
    if (!this.tenants.has(tenantId)) {
      this.tenants.set(tenantId, { id: tenantId, name: tenantId, personal: false });
    }
    this.memberships.push({
      tenantId,
      userId,
      roles: normalizeTenantRoles(roles),
      lastActiveAt: 0,
      joinedAt: new Date(),
    });
  }

  removeMembership(tenantId: string, userId: string): void {
    const index = this.memberships.findIndex((m) => m.tenantId === tenantId && m.userId === userId);
    if (index >= 0) this.memberships.splice(index, 1);
  }

  /** Replaces a member's roles in one tenant (tests promote or demote; B2-13 adds the real API). */
  setMembershipRoles(tenantId: string, userId: string, roles: TenantRole[]): void {
    const membership = this.membership(tenantId, userId);
    if (membership) membership.roles = normalizeTenantRoles(roles);
  }

  byEmail(email: string): StoredUser | undefined {
    return [...this.users.values()].find((entry) => entry.user.email === email);
  }
}

export class FakeAuthPort extends AuthPort {
  constructor(
    private readonly state: FakeIdentityState,
    private readonly tokens: TokenIssuer,
    private readonly denylist: AccessTokenDenylist,
  ) {
    super();
  }

  async register(input: RegisterRequest): Promise<AuthTokens> {
    this.state.calls.push('AuthService.Register');
    const email = normalizeEmail(input.email);
    if (this.state.byEmail(email)) throw new EmailAlreadyTakenException();
    const now = new Date();
    const user: User = {
      id: generateId(),
      email,
      displayName: input.displayName.trim(),
      roles: [],
      createdAt: now,
      updatedAt: now,
    };
    this.state.users.set(user.id, { user, password: input.password });
    const tenantId = generateId();
    this.state.tenants.set(tenantId, {
      id: tenantId,
      name: `${user.displayName}'s workspace`,
      personal: true,
    });
    this.state.memberships.push({
      tenantId,
      userId: user.id,
      roles: ['owner'],
      lastActiveAt: Date.now(),
      joinedAt: now,
    });
    return this.issue(user, tenantId);
  }

  async login(input: LoginRequest): Promise<AuthTokens> {
    this.state.calls.push('AuthService.Login');
    const entry = this.state.byEmail(normalizeEmail(input.email));
    if (entry?.password !== input.password) throw new InvalidCredentialsException();
    const membership =
      input.tenantId === undefined
        ? this.state.membershipsOf(entry.user.id)[0]
        : this.state.membership(input.tenantId, entry.user.id);
    if (!membership) {
      if (input.tenantId !== undefined) throw new TenantAccessDeniedException();
      throw new InvalidCredentialsException();
    }
    membership.lastActiveAt = Date.now();
    return this.issue(entry.user, membership.tenantId);
  }

  async refreshTokens(input: RefreshTokensRequest): Promise<AuthTokens> {
    this.state.calls.push('AuthService.RefreshTokens');
    const claims = await this.tokens.verifyRefreshToken(input.refreshToken).catch(() => {
      throw new InvalidRefreshTokenException();
    });
    const entry = this.state.users.get(claims.sub);
    if (!entry) throw new InvalidRefreshTokenException();
    const session = this.state.sessions.get(claims.jti);
    if (!session || session.userId !== entry.user.id) throw new InvalidRefreshTokenException();
    this.state.sessions.delete(claims.jti);
    if (!this.state.membership(session.tenantId, entry.user.id)) {
      throw new MembershipRevokedException();
    }
    return this.issue(entry.user, session.tenantId);
  }

  async logout(input: LogoutRequest): Promise<void> {
    this.state.calls.push('AuthService.Logout');
    // identity-service denylists the access jti in the Redis the gateway reads.
    await this.denylist.deny(input.accessTokenJti, Number(input.accessTokenExp));
  }

  async switchTenant(input: SwitchTenantRequest): Promise<AuthTokens> {
    this.state.calls.push('AuthService.SwitchTenant');
    const claims = await this.tokens.verifyRefreshToken(input.refreshToken).catch(() => {
      throw new InvalidRefreshTokenException();
    });
    const session = this.state.sessions.get(claims.jti);
    if (claims.sub !== input.userId || session?.userId !== input.userId) {
      throw new InvalidRefreshTokenException();
    }
    const membership = this.state.membership(input.tenantId, input.userId);
    if (!membership) throw new TenantAccessDeniedException();
    const entry = this.state.users.get(input.userId);
    if (!entry) throw new InvalidRefreshTokenException();
    await this.denylist.deny(input.accessTokenJti, Number(input.accessTokenExp));
    this.state.sessions.delete(claims.jti);
    membership.lastActiveAt = Date.now();
    return this.issue(entry.user, input.tenantId);
  }

  async staffSwitchIn(input: StaffSwitchInRequest): Promise<StaffAccessToken> {
    this.state.calls.push('AuthService.StaffSwitchIn');
    if (!this.state.staff.has(input.staffUserId)) throw new NotPlatformStaffException();
    if (!this.state.tenants.has(input.tenantId)) {
      throw new EntityNotFoundException('Tenant', input.tenantId);
    }
    const entry = this.state.users.get(input.staffUserId);
    if (!entry) throw new NotPlatformStaffException();
    const access = await this.tokens.issueAccessToken(
      {
        id: entry.user.id,
        email: entry.user.email,
        tenantId: input.tenantId,
        roles: ['admin'],
        staff: true,
      },
      { ttlSec: 900 },
    );
    const auditEventId = generateId();
    this.state.auditEvents.push({
      id: auditEventId,
      tenantId: input.tenantId,
      actorId: input.staffUserId,
      type: AUDIT_EVENT_TYPES.STAFF_SWITCH_IN,
      data: { reason: input.reason.trim(), accessTokenJti: access.jti },
    });
    return {
      accessToken: access.token,
      expiresIn: access.expiresIn,
      tokenType: 'Bearer',
      tenantId: input.tenantId,
      auditEventId,
    };
  }

  async staffSwitchOut(input: StaffSwitchOutRequest): Promise<void> {
    this.state.calls.push('AuthService.StaffSwitchOut');
    await this.denylist.deny(input.accessTokenJti, Number(input.accessTokenExp));
    this.state.auditEvents.push({
      id: generateId(),
      tenantId: input.tenantId,
      actorId: input.staffUserId,
      type: AUDIT_EVENT_TYPES.STAFF_SWITCH_OUT,
      data: { accessTokenJti: input.accessTokenJti },
    });
  }

  private async issue(user: User, tenantId: string): Promise<AuthTokens> {
    const roles = [...(this.state.membership(tenantId, user.id)?.roles ?? [])];
    const access = await this.tokens.issueAccessToken({
      id: user.id,
      email: user.email,
      tenantId,
      roles,
    });
    const sessionId = generateId();
    this.state.sessions.set(sessionId, { userId: user.id, tenantId });
    const refresh = await this.tokens.issueRefreshToken({ userId: user.id, sessionId });
    return {
      accessToken: access.token,
      refreshToken: refresh.token,
      expiresIn: access.expiresIn,
      tokenType: 'Bearer',
      user,
      tenantId,
      tenantRoles: roles,
    };
  }
}

export class FakeUsersPort extends UsersPort {
  constructor(private readonly state: FakeIdentityState) {
    super();
  }

  async getUser(id: string, scope?: { tenantId: string }): Promise<User> {
    this.state.calls.push('UsersService.GetUser');
    const entry = this.state.users.get(id);
    if (!entry) throw new EntityNotFoundException('User', id);
    if (scope !== undefined && this.state.membership(scope.tenantId, id) === undefined) {
      throw new EntityNotFoundException('User', id);
    }
    return entry.user;
  }

  async getUsersByIds(ids: readonly string[]): Promise<User[]> {
    this.state.calls.push('UsersService.GetUsersByIds');
    return [...new Set(ids)].flatMap((id) => {
      const entry = this.state.users.get(id);
      return entry ? [entry.user] : [];
    });
  }

  async listUsers(query: ListUsersRequest): Promise<UserPage> {
    this.state.calls.push('UsersService.ListUsers');
    const items = [...this.state.users.values()]
      .filter((entry) => this.state.membership(query.tenantId ?? '', entry.user.id) !== undefined)
      .map((entry) => entry.user)
      .sort((a, b) => b.id.localeCompare(a.id))
      .slice(0, query.limit);
    return { items };
  }
}
