package com.dawnstack.auth.service;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.security.SecureRandom;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/** 单实例内存实现（默认）。多实例部署请设置 dawnstack.jwt.refresh-store=redis。 */
@Component
@ConditionalOnProperty(name = "dawnstack.jwt.refresh-store", havingValue = "memory", matchIfMissing = true)
public class InMemoryRefreshTokenStore implements RefreshTokenStore {

    private final Map<String, Entry> store = new ConcurrentHashMap<>();
    private final SecureRandom random = new SecureRandom();
    private final java.util.concurrent.atomic.AtomicLong issued = new java.util.concurrent.atomic.AtomicLong();

    @Override
    public String issue(long userId, long ttlSeconds) {
        // add by ydlixd 2026-12-23: 安全修复 M8，周期性清理过期条目，避免只签发不消费/注销时 Map 无限增长
        if ((issued.incrementAndGet() & 0xFF) == 0) pruneExpired();
        String token = newToken(random);
        store.put(token, new Entry(userId, Instant.now().plusSeconds(ttlSeconds)));
        return token;
    }

    private void pruneExpired() {
        Instant now = Instant.now();
        store.entrySet().removeIf(en -> en.getValue().expiresAt().isBefore(now));
        if (store.size() > 1_000_000) {
            // 极端情况下兜底：剔除最近已过期的一半条目仍不足时，随机淘汰最旧一批无法保证，故仅清空过期项后保留上限
            store.clear();
        }
    }

    @Override
    public Optional<Entry> consume(String token) {
        Entry e = store.remove(token);
        if (e == null) return Optional.empty();
        if (e.expiresAt().isBefore(Instant.now())) return Optional.empty();
        return Optional.of(e);
    }

    @Override
    public void revoke(String token) {
        if (token != null) store.remove(token);
    }

    @Override
    public void revokeAllForUser(long userId) {
        store.entrySet().removeIf(en -> en.getValue().userId() == userId);
    }

    static String newToken(SecureRandom random) {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
}
