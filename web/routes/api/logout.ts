// POST /api/logout。本体は server/auth.ts
import { defineHandler } from 'void';
import { logout } from '../../server/auth';

export const POST = defineHandler((c) => logout(c.req.raw));
