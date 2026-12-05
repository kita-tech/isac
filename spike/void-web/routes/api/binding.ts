import { defineHandler } from 'void';

export const GET = defineHandler(async (c) => {
  const svc = (c.env as Record<string, any>).MEMORY_SERVICE;
  if (!svc) return c.json({ bound: false });
  const res = await svc.fetch('http://memory/health');
  return c.json({ bound: true, status: res.status, body: await res.text() });
});
