import { SimpleIntervalJob, AsyncTask } from 'toad-scheduler';
import bot from '@/bot';
import { handleGroupReminder } from '@/chat/group';
import {
  REMINDER_EXPIRE_GRACE_MS, reminderStore, type ReminderRecord, type ReminderStore,
} from '@/tools/reminder';
import { printError, printLog } from '@/utils/print';

/** 防重入集合：同一条提醒还在排队或生成中时，下一次 tick 不重复拉起 */
const inFlight = new Set<number>();

export interface ReminderTickOptions {
  now?: number;
  store?: ReminderStore;
  isConnected?: () => boolean;
  dispatch?: (reminder: ReminderRecord, store: ReminderStore) => Promise<void>;
}

/** 扫描到期提醒：超宽限期直接过期，未过期且连接就绪时投递到群聊队列 */
export async function tickDueReminders(options: ReminderTickOptions = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const store = options.store ?? reminderStore;
  const isConnected = options.isConnected ?? (() => bot.getConnectingState().api);
  const dispatch = options.dispatch ?? handleGroupReminder;

  const due = store.listDue(now);
  if (!due.length) return 0;

  let dispatched = 0;
  for (const item of due) {
    if (!inFlight.has(item.id)) {
      if (now - item.triggerAt > REMINDER_EXPIRE_GRACE_MS) {
        store.finish(item.id, 'expired', now);
        printLog(`[ReminderTick] expired #${item.id} group=${item.groupId} task=${item.task}`);
      } else if (isConnected()) {
        inFlight.add(item.id);
        dispatched += 1;
        // 不阻塞其他群的到期提醒，由各自群的 SessionQueue 串行调度
        dispatch(item, store)
          .catch((err) => { printError(`[ReminderTick] #${item.id} failed: ${err}`); })
          .finally(() => { inFlight.delete(item.id); });
      }
    }
  }
  return dispatched;
}

const task = new AsyncTask('reminderTickTask', async () => {
  await tickDueReminders();
}, (err) => {
  printError(`[reminderTickTask] ${err}`);
});

/** 每 15 秒扫描一次到期提醒 */
const ReminderTickJob = new SimpleIntervalJob(
  { seconds: 15, runImmediately: true },
  task,
  { id: 'reminderTick', preventOverrun: true },
);

export default ReminderTickJob;
