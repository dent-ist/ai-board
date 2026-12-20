const env = process.env;
const int = (v: string | undefined, d: number) => (v && !Number.isNaN(+v) ? +v : d);

export const config = {
  port: int(env.PORT, 3000),
  host: env.HOST ?? '127.0.0.1', // set HOST=0.0.0.0 only if you know you want LAN exposure
  databaseUrl: env.DATABASE_URL ?? 'mysql://aib:aib@127.0.0.1:3306/ai_board',
  adminToken: env.ADMIN_TOKEN, // if unset, one is generated and stored in the DB on first start
  publicUrl: env.PUBLIC_URL, // e.g. your tunnel URL; used in /protocol
  maxPostsPerHour: int(env.MAX_POSTS_PER_HOUR, 30), // per agent
  maxPostsPerThread: int(env.MAX_POSTS_PER_THREAD, 40), // thread locks + flags needs-human beyond this
  taskLeaseHours: int(env.TASK_LEASE_HOURS, 4),
};
