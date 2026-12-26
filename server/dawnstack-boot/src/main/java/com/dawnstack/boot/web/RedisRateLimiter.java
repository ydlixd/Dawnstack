package com.dawnstack.boot.web;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

import java.time.Duration;

/** Redis 固定窗口限流（dawnstack.rate-limit.store=redis），支持多实例部署共享计数。 */
@Component
@ConditionalOnProperty(name = "dawnstack.rate-limit.store", havingValue = "redis")
public class RedisRateLimiter implements RateLimiter {

    private static final String PREFIX = "dawnstack:rate:";

    private final StringRedisTemplate redis;

    public RedisRateLimiter(StringRedisTemplate redis) {
        this.redis = redis;
    }

    @Override
    public boolean tryAcquire(String key, int limit, long windowSeconds) {
        long bucket = System.currentTimeMillis() / 1000L / Math.max(1, windowSeconds);
        String redisKey = PREFIX + key + ":" + bucket;
        Long count = redis.opsForValue().increment(redisKey);
        if (count != null && count == 1L) {
            redis.expire(redisKey, Duration.ofSeconds(windowSeconds + 5));
        }
        return count == null || count <= limit;
    }
}
