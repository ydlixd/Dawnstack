package com.dawnstack.boot.web;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 单实例滑动窗口限流（dawnstack.rate-limit.store=memory，默认）。
 *
 * add by ydlixd 2026-12-23: 安全修复 H1 配套。
 * 旧实现只增不减，任意请求（或伪造 X-Forwarded-For / 随机分享 token）都会生成新 key，长期运行内存无限增长（DoS）。
 * 现限制 key 总数上限：达到上限时先清理过期队列，仍超限则淘汰最早插入的 key。
 */
@Component
@ConditionalOnProperty(name = "dawnstack.rate-limit.store", havingValue = "memory", matchIfMissing = true)
public class InMemoryRateLimiter implements RateLimiter {

    private static final int MAX_KEYS = 100_000;

    private final Map<String, Deque<Long>> hits = new ConcurrentHashMap<>();

    @Override
    public boolean tryAcquire(String key, int limit, long windowSeconds) {
        long now = System.currentTimeMillis();
        long windowMs = windowSeconds * 1000L;
        if (!hits.containsKey(key) && hits.size() >= MAX_KEYS) {
            evict(now, windowMs);
        }
        Deque<Long> q = hits.computeIfAbsent(key, k -> new ArrayDeque<>());
        synchronized (q) {
            while (!q.isEmpty() && now - q.peekFirst() > windowMs) q.pollFirst();
            if (q.size() >= limit) return false;
            q.addLast(now);
            return true;
        }
    }

    private void evict(long now, long windowMs) {
        hits.entrySet().removeIf(e -> {
            Deque<Long> q = e.getValue();
            synchronized (q) {
                Long first = q.peekFirst();
                return first == null || now - first > windowMs;
            }
        });
        // 全部 key 都在活跃窗口内时，按迭代顺序淘汰一部分（ConcurrentHashMap 无严格顺序，仅用于限制内存上界）
        if (hits.size() < MAX_KEYS) return;
        int toRemove = Math.max(1, hits.size() / 10);
        java.util.Iterator<String> it = hits.keySet().iterator();
        while (it.hasNext() && toRemove-- > 0) {
            it.next();
            it.remove();
        }
    }
}
