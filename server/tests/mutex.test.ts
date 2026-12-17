import { describe, it, expect, vi } from 'vitest';
import { MutexManager } from '../src/mutex';

describe('MutexManager', () => {
  let emit: ReturnType<typeof vi.fn>;
  let mutex: MutexManager;

  beforeEach(() => {
    emit = vi.fn();
    mutex = new MutexManager(emit);
  });

  it('should acquire agent when free', async () => {
    await mutex.acquireAgent('agent-1', 'ctx-1');
    const acquired = mutex.getAcquiredAgents();
    expect(acquired.has('agent-1')).toBe(true);
    expect(acquired.get('agent-1')).toBe('ctx-1');
  });

  it('should block agent when busy in another context', async () => {
    await mutex.acquireAgent('agent-1', 'ctx-1');

    let resolved = false;
    const p = mutex.acquireAgent('agent-1', 'ctx-2').then(() => {
      resolved = true;
    });

    expect(resolved).toBe(false);
    expect(emit).toHaveBeenCalledWith({
      type: 'chain_waiting',
      ctxId: 'ctx-2',
      agentId: 'agent-1'
    });

    await mutex.releaseAgent('agent-1');
    await p;
    expect(resolved).toBe(true);
  });

  it('should maintain FIFO queue for multiple waiters', async () => {
    await mutex.acquireAgent('agent-1', 'ctx-1');

    const order: string[] = [];
    const p1 = mutex.acquireAgent('agent-1', 'ctx-2').then(() => {
      order.push('ctx-2');
    });
    const p2 = mutex.acquireAgent('agent-1', 'ctx-3').then(() => {
      order.push('ctx-3');
    });

    expect(emit).toHaveBeenCalledTimes(2);

    await mutex.releaseAgent('agent-1');
    await p1;
    expect(order).toEqual(['ctx-2']);
    expect(mutex.getAcquiredAgents().get('agent-1')).toBe('ctx-2');

    await mutex.releaseAgent('agent-1');
    await p2;
    expect(order).toEqual(['ctx-2', 'ctx-3']);
  });

  it('should release agent when no waiters', async () => {
    await mutex.acquireAgent('agent-1', 'ctx-1');
    expect(mutex.getAcquiredAgents().has('agent-1')).toBe(true);

    mutex.releaseAgent('agent-1');
    expect(mutex.getAcquiredAgents().has('agent-1')).toBe(false);
  });

  it('should handle parallel acquires for different agents', async () => {
    const p1 = mutex.acquireAgent('agent-1', 'ctx-1');
    const p2 = mutex.acquireAgent('agent-2', 'ctx-2');

    await Promise.all([p1, p2]);

    const acquired = mutex.getAcquiredAgents();
    expect(acquired.has('agent-1')).toBe(true);
    expect(acquired.has('agent-2')).toBe(true);
    expect(emit).not.toHaveBeenCalled();
  });

  it('should chain release to next waiter automatically', async () => {
    await mutex.acquireAgent('agent-1', 'ctx-1');

    let ctx2Resolved = false;
    const p2 = mutex.acquireAgent('agent-1', 'ctx-2').then(() => {
      ctx2Resolved = true;
    });

    let ctx3Resolved = false;
    const p3 = mutex.acquireAgent('agent-1', 'ctx-3').then(() => {
      ctx3Resolved = true;
    });

    expect(ctx2Resolved).toBe(false);
    expect(ctx3Resolved).toBe(false);

    mutex.releaseAgent('agent-1');
    await p2;
    expect(ctx2Resolved).toBe(true);
    expect(ctx3Resolved).toBe(false);
    expect(mutex.getAcquiredAgents().get('agent-1')).toBe('ctx-2');

    mutex.releaseAgent('agent-1');
    await p3;
    expect(ctx3Resolved).toBe(true);
  });

  // ——— WP-C/H3: отмена waiter'ов контекста (abort/delete_context) ———

  describe('cancelContextWaiters (WP-C/H3)', () => {
    it('отменённый waiter резолвится false и не получает владение', async () => {
      await mutex.acquireAgent('agent-1', 'ctx-1');

      const p2 = mutex.acquireAgent('agent-1', 'ctx-2');
      const p3 = mutex.acquireAgent('agent-1', 'ctx-3');
      await Promise.resolve(); // пуш waiter'ов синхронный, но подстразуемся

      expect(mutex.cancelContextWaiters('ctx-2')).toBe(true);
      // ctx-2 вышел из очереди до старта работы; владение — не его
      await expect(p2).resolves.toBe(false);
      expect(mutex.getAcquiredAgents().get('agent-1')).toBe('ctx-1');

      // ctx-3 не задет и получает владение при освобождении
      await mutex.releaseAgent('agent-1');
      await expect(p3).resolves.toBe(true);
      expect(mutex.getAcquiredAgents().get('agent-1')).toBe('ctx-3');
    });

    it("отменяет waiter'ы контекста во всех очередях агентов", async () => {
      await mutex.acquireAgent('agent-1', 'ctx-x');
      await mutex.acquireAgent('agent-2', 'ctx-y');
      const p1 = mutex.acquireAgent('agent-1', 'ctx-target');
      const p2 = mutex.acquireAgent('agent-2', 'ctx-target');

      expect(mutex.cancelContextWaiters('ctx-target')).toBe(true);
      await expect(p1).resolves.toBe(false);
      await expect(p2).resolves.toBe(false);
      // Оба агента по-прежнему заняты своими исходными контекстами
      expect(mutex.getAcquiredAgents().get('agent-1')).toBe('ctx-x');
      expect(mutex.getAcquiredAgents().get('agent-2')).toBe('ctx-y');
    });

    it("возвращает false, если waiter'ов контекста нет", async () => {
      await mutex.acquireAgent('agent-1', 'ctx-1');
      expect(mutex.cancelContextWaiters('ctx-none')).toBe(false);
      // Повторная отмена идемпотентна
      expect(mutex.cancelContextWaiters('ctx-none')).toBe(false);
      // WP-R3d (#27): нечего отменять — событие не эмитится
      expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_wait_cancelled' }));
    });

    // WP-R3d (#27): отмена waiter'ов эмитит agent_wait_cancelled — иначе UI залипает в chain_waiting
    it("эмитит agent_wait_cancelled на каждого отменённого waiter'а (#27)", async () => {
      await mutex.acquireAgent('agent-1', 'ctx-x');
      await mutex.acquireAgent('agent-2', 'ctx-y');
      const p1 = mutex.acquireAgent('agent-1', 'ctx-target');
      const p2 = mutex.acquireAgent('agent-2', 'ctx-target');

      expect(mutex.cancelContextWaiters('ctx-target')).toBe(true);
      expect(emit).toHaveBeenCalledWith({ type: 'agent_wait_cancelled', ctxId: 'ctx-target', agentId: 'agent-1' });
      expect(emit).toHaveBeenCalledWith({ type: 'agent_wait_cancelled', ctxId: 'ctx-target', agentId: 'agent-2' });
      await expect(p1).resolves.toBe(false);
      await expect(p2).resolves.toBe(false);
    });

    it('не эмитит agent_wait_cancelled для чужих очередей при отмене (#27)', async () => {
      await mutex.acquireAgent('agent-1', 'ctx-owner');
      const p = mutex.acquireAgent('agent-1', 'ctx-victim');
      emit.mockClear();

      mutex.cancelContextWaiters('ctx-other'); // не тот контекст — waiter жив
      expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_wait_cancelled' }));

      mutex.releaseAgent('agent-1');
      await expect(p).resolves.toBe(true);
    });

    it('acquire без ожидания возвращает true (владение сразу)', async () => {
      await expect(mutex.acquireAgent('agent-1', 'ctx-1')).resolves.toBe(true);
    });
  });
});
