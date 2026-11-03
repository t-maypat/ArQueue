import type { Redis } from 'ioredis';

// Lua scripts run atomically on the Redis server, so a crash or a competing
// worker can never observe a task half-way between two lists.

// Settle a task that left the processing list: either reschedule it or dead-letter it.
// The LREM acts as an ownership check - if another worker (or the stuck-task
// recovery loop) already settled this entry, nothing is written and 0 is returned.
// KEYS: processing, delayed, dead_letter, task hash
// ARGV: raw entry, serialized task, mode ('retry' | 'dead'), nextRun, retries, lastError
const SETTLE_TASK = `
if redis.call('LREM', KEYS[1], 1, ARGV[1]) == 0 then
  return 0
end
if ARGV[3] == 'retry' then
  redis.call('ZADD', KEYS[2], ARGV[4], ARGV[2])
  redis.call('HSET', KEYS[4], 'data', ARGV[2], 'status', 'scheduled', 'retries', ARGV[5], 'lastError', ARGV[6])
else
  redis.call('LPUSH', KEYS[3], ARGV[2])
  redis.call('HSET', KEYS[4], 'data', ARGV[2], 'status', 'failed', 'retries', ARGV[5], 'lastError', ARGV[6])
end
return 1
`;

// Move due tasks from the delayed set to the pending list. ZREM and RPUSH happen
// together, so two workers scanning at once cannot both enqueue the same task.
// KEYS: delayed, pending
// ARGV: now, limit
const MOVE_DUE_TASKS = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
for _, raw in ipairs(items) do
  redis.call('ZREM', KEYS[1], raw)
  redis.call('RPUSH', KEYS[2], raw)
end
return #items
`;

export type SettleMode = 'retry' | 'dead';

export interface QueueRedis extends Redis {
  settleTask(
    processing: string, delayed: string, deadLetter: string, taskKey: string,
    raw: string, serialized: string, mode: SettleMode, nextRun: number, retries: number, lastError: string
  ): Promise<number>;
  moveDueTasks(delayed: string, pending: string, now: number, limit: number): Promise<number>;
}

export function registerScripts(redis: Redis): QueueRedis {
  redis.defineCommand('settleTask', { numberOfKeys: 4, lua: SETTLE_TASK });
  redis.defineCommand('moveDueTasks', { numberOfKeys: 2, lua: MOVE_DUE_TASKS });
  return redis as QueueRedis;
}
