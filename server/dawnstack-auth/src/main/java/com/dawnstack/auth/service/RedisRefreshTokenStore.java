package com.dawnstack.auth.service;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import java.util.Set;

/**
 * Redis 刷新令牌存储（dawnstack.jwt.refresh-store=redis），支持多实例部署与水平扩展。
 * 结构：dawnstack:refresh:token:{token} -> "{userId}:{expireEpochMs}"（带 TTL）
 *       dawnstack:refresh:user:{userId}  -> Set<token>（支持按用户批量吊销）
 */
@Component
@ConditionalOnProperty(name = "dawnstack.jwt.refresh-store", havingValue = "redis")
public class RedisRefreshTokenStore implements RefreshTokenStore {

    private static final String TOKEN_PREFIX = "dawnstack:refresh:token:";
    private static final String USER_PREFIX = "dawnstack:refresh:user:";

    private final StringRedisTemplate redis;
    private final SecureRandom random = new SecureRandom();

    public RedisRefreshTokenStore(StringRedisTemplate redis) {
        this.redis = redis;
    }

    @Override
    public String issue(long userId, long ttlSeconds) {
        String token = InMemoryRefreshTokenStore.newToken(random);
        Instant expiresAt = Instant.now().plusSeconds(ttlSeconds);
        redis.opsForValue().set(TOKEN_PREFIX + token, userId + ":" + expiresAt.toEpochMilli(), Duration.ofSeconds(ttlSeconds));
        String userKey = USER_PREFIX + userId;
        redis.opsForSet().add(userKey, token);
        redis.expire(userKey, Duration.ofSeconds(ttlSeconds));
        return token;
    }

    @Override
    public Optional<Entry> consume(String token) {
        if (token == null || token.isBlank()) return Optional.empty();
        String value = redis.opsForValue().getAndDelete(TOKEN_PREFIX + token);
        if (value == null) return Optional.empty();
        String[] parts = value.split(":");
        if (parts.length != 2) return Optional.empty();
        long userId = Long.parseLong(parts[0]);
        Instant expiresAt = Instant.ofEpochMilli(Long.parseLong(parts[1]));
        redis.opsForSet().remove(USER_PREFIX + userId, token);
        if (expiresAt.isBefore(Instant.now())) return Optional.empty();
        return Optional.of(new Entry(userId, expiresAt));
    }

    @Override
    public void revoke(String token) {
        if (token == null || token.isBlank()) return;
        String value = redis.opsForValue().getAndDelete(TOKEN_PREFIX + token);
        if (value != null) {
            String userId = value.split(":")[0];
            redis.opsForSet().remove(USER_PREFIX + userId, token);
        }
    }

    @Override
    public void revokeAllForUser(long userId) {
        String userKey = USER_PREFIX + userId;
        Set<String> tokens = redis.opsForSet().members(userKey);
        if (tokens != null) {
            for (String token : tokens) {
                redis.delete(TOKEN_PREFIX + token);
            }
        }
        redis.delete(userKey);
    }
}
