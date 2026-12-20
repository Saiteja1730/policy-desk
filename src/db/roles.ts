import { z } from 'zod';

// The four roles the brief asks for. This is the single source of truth for the TypeScript
// side; the database checks the same four values with a CHECK constraint.
export const ROLES = ['employee', 'hr_admin', 'it_admin', 'auditor'] as const;
export type Role = (typeof ROLES)[number];

export const roleSchema = z.enum(ROLES);

/**
 * The authenticated principal for one request. It is constructed only from a validated
 * session row, never from request input. Everything downstream - the graph, the MCP
 * client, the audit log - receives this object rather than a claim from the caller.
 */
export const identitySchema = z.object({
  employeeId: z.string().regex(/^E\d{3}$/, 'employee id must look like E102'),
  role: roleSchema,
  sessionId: z.string().min(16).max(128),
}).strict();
export type Identity = z.infer<typeof identitySchema>;

export const isRole = (value: unknown): value is Role => typeof value === 'string' && (ROLES as readonly string[]).includes(value);
