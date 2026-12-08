import { randomUUID } from 'node:crypto';

import {
  check,
  digest,
  Fault,
  id,
  readJson,
  token,
  verifyToken,
  withQueue,
  writeJson,
} from './files.mjs';

function publicIdentity({ id, label, roles }) {
  return { id, label, roles };
}

function knownRoles(access, roles) {
  return roles.every((role) => access.roles.some((known) => known.id === role));
}

function activeIdentity(access, identityId) {
  return access.identities.find((identity) => identity.id === identityId && !identity.disabled);
}

function validLabel(label) {
  return typeof label === 'string' && label.trim() && label.length <= 100;
}

export class WorldAccess {
  constructor(file) {
    this.file = file;
    this.queue = withQueue();
    this.revokeListeners = new Set();
  }

  read() {
    return readJson(this.file);
  }

  async acceptsVisibility(documents) {
    const { roles, identities } = await this.read();
    const catalog = new Set([
      'public',
      ...roles.map((role) => 'role:' + role.id),
      ...identities.map((identity) => 'identity:' + identity.id),
    ]);
    return documents.every((doc) => doc.access.every((entry) => catalog.has(entry)));
  }

  async roles() {
    return (await this.read()).roles;
  }

  async identities() {
    return (await this.read()).identities
      .filter((identity) => !identity.disabled)
      .map(({ credentials, ...identity }) => identity);
  }

  async identity(identityId) {
    const identity = activeIdentity(await this.read(), identityId);
    check(identity, 'FORBIDDEN', 'Unknown or disabled identity.', 403);
    return publicIdentity(identity);
  }

  change(apply, afterSave = () => {}) {
    return this.queue(async () => {
      const access = await this.read();
      const value = apply(access);
      await writeJson(this.file, access);
      afterSave();
      return value;
    });
  }

  async addRole({ role, label }) {
    check(id(role) && validLabel(label), 'INVALID_ROLE', 'Role ID and label are required.');
    return this.change((access) => {
      check(
        !access.roles.some((known) => known.id === role),
        'INVALID_ROLE',
        'That role already exists.',
        409,
      );
      access.roles.push({ id: role, label: label.trim() });
      return access.roles;
    });
  }

  async addIdentity({ identity, label, roles = [] }) {
    check(
      id(identity) && validLabel(label) && Array.isArray(roles),
      'INVALID_IDENTITY',
      'Provide a valid identity ID and label.',
    );
    return this.change((access) => {
      const exists = access.identities.some((known) => known.id === identity);
      check(
        !exists && knownRoles(access, roles),
        'INVALID_IDENTITY',
        'An identity already exists or references an unknown role.',
      );
      const created = {
        id: identity,
        label: label.trim(),
        roles: [...new Set(roles)],
        credentials: [],
      };
      access.identities.push(created);
      return publicIdentity(created);
    });
  }

  async setIdentityRoles(identityId, roles) {
    check(Array.isArray(roles), 'INVALID_ROLE', 'Roles must be a list.');
    return this.change((access) => {
      const identity = activeIdentity(access, identityId);
      check(identity && knownRoles(access, roles), 'INVALID_ROLE', 'Unknown identity or role.');
      identity.roles = [...new Set(roles)];
      return publicIdentity(identity);
    });
  }

  async credentials(identityId) {
    const identity = activeIdentity(await this.read(), identityId);
    check(identity, 'FORBIDDEN', 'Unknown identity.', 403);
    return identity.credentials.map(({ id, label, createdAt }) => ({
      id,
      label: label ?? 'External client',
      createdAt,
    }));
  }

  async issue(identityId, label = 'External client') {
    check(
      validLabel(label),
      'INVALID_CREDENTIAL',
      'Enter a connection name of up to 100 characters.',
    );
    return this.change((access) => {
      const identity = activeIdentity(access, identityId);
      check(identity, 'FORBIDDEN', 'Unknown identity.', 403);
      const secret = token();
      const credential = randomUUID();
      identity.credentials.push({
        id: credential,
        label: label.trim(),
        hash: digest(secret),
        createdAt: new Date().toISOString(),
      });
      return { credential, token: secret, identity: identityId };
    });
  }

  onCredentialRevoked(listener) {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  async revoke(identityId, credential) {
    check(id(credential), 'INVALID_CREDENTIAL', 'Choose an existing connection.');
    return this.change(
      (access) => {
        // Revocation also applies to connections belonging to disabled identities.
        const identity = access.identities.find((known) => known.id === identityId);
        check(identity, 'FORBIDDEN', 'Unknown identity.', 403);
        check(
          identity.credentials.some((known) => known.id === credential),
          'NOT_FOUND',
          'Connection not found.',
          404,
        );
        identity.credentials = identity.credentials.filter((known) => known.id !== credential);
        return { ok: true };
      },
      () => {
        for (const listener of this.revokeListeners) {
          listener(credential);
        }
      },
    );
  }

  async authenticate(secret) {
    check(
      typeof secret === 'string' && secret.length <= 100,
      'FORBIDDEN',
      'Player bearer token required.',
      401,
    );
    for (const identity of (await this.read()).identities) {
      if (identity.disabled) {
        continue;
      }
      const match = identity.credentials.find((credential) => verifyToken(secret, credential.hash));
      if (match) {
        return { ...publicIdentity(identity), credential: match.id };
      }
    }
    throw new Fault('FORBIDDEN', 'That player token is invalid or revoked.', 401);
  }
}
