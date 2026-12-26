package com.dawnstack.auth.service;

import java.time.Instant;
import java.util.Optional;

/** 刷新令牌存储抽象：默认内存实现，多实例部署切换为 Redis 实现。 */
public interface RefreshTokenStore {

    record Entry(long userId, Instant expiresAt) {
    }

    String issue(long userId, long ttlSeconds);

    /** 取出并作废（刷新令牌轮换：每个刷新令牌只能使用一次） */
    Optional<Entry> consume(String token);

    void revoke(String token);

    void revokeAllForUser(long userId);
}
